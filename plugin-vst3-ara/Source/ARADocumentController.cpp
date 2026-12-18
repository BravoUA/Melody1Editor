#include "ARADocumentController.h"

#if JucePlugin_Enable_ARA

#include <algorithm>
#include <cmath>
#include <limits>
#include <set>

namespace
{
inline uint64_t hashMix (uint64_t h, uint64_t v) noexcept
{
    h ^= v + 0x9e3779b97f4a7c15ULL + (h << 6) + (h >> 2);
    return h;
}

template <typename Prop>
juce::String extractAraName (const Prop& prop)
{
    using T = std::decay_t<Prop>;
    if constexpr (std::is_convertible_v<T, juce::String>)
        return juce::String (prop);
    else if constexpr (std::is_convertible_v<T, const char*>)
        return prop != nullptr ? juce::String::fromUTF8 (prop) : juce::String();
    else if constexpr (requires { prop.c_str(); })
        return juce::String::fromUTF8 (prop.c_str());
    else if constexpr (requires { static_cast<bool> (prop); *prop; })
    {
        if (! static_cast<bool> (prop))
            return {};
        const auto& inner = *prop;
        using I = std::decay_t<decltype (inner)>;
        if constexpr (std::is_convertible_v<I, const char*>)
            return inner != nullptr ? juce::String::fromUTF8 (inner) : juce::String();
        else if constexpr (requires { inner.c_str(); })
            return juce::String::fromUTF8 (inner.c_str());
        else
            return {};
    }
    else
        return {};
}

bool writeBufferAsWav16 (const juce::AudioBuffer<float>& pcm, double sampleRate, juce::MemoryBlock& outWav)
{
    outWav.reset();
    if (pcm.getNumSamples() <= 0 || pcm.getNumChannels() <= 0)
        return false;

    juce::WavAudioFormat wavFormat;
    auto memStream = std::make_unique<juce::MemoryOutputStream> (outWav, false);
    std::unique_ptr<juce::AudioFormatWriter> writer (
        wavFormat.createWriterFor (memStream.release(),
                                   sampleRate > 0.0 ? sampleRate : 48000.0,
                                   static_cast<unsigned int> (pcm.getNumChannels()),
                                   16,
                                   {},
                                   0));
    if (writer == nullptr)
        return false;

    return writer->writeFromAudioSampleBuffer (pcm, 0, pcm.getNumSamples());
}
} // namespace

//==============================================================================
// MelodyneARAPlaybackRenderer
//==============================================================================

MelodyneARADocumentController* MelodyneARAPlaybackRenderer::getMelodyneController() const noexcept
{
    return juce::ARADocumentControllerSpecialisation::getSpecialisedDocumentController<MelodyneARADocumentController> (
        getDocumentController());
}

void MelodyneARAPlaybackRenderer::prepareToPlay (double sampleRate,
                                                 int maximumSamplesPerBlock,
                                                 int numChannels,
                                                 juce::AudioProcessor::ProcessingPrecision precision,
                                                 juce::ARARenderer::AlwaysNonRealtime alwaysNonRealtime)
{
    juce::ignoreUnused (precision, alwaysNonRealtime);
    currentSampleRate = sampleRate > 0.0 ? sampleRate : 48000.0;
    maxBlockSize = juce::jmax (64, maximumSamplesPerBlock);
    tempReadBuffer.setSize (juce::jmax (1, numChannels), maxBlockSize, false, true, true);

    std::set<juce::ARAAudioSource*> activeSources;
    for (const auto* region : getPlaybackRegions())
    {
        if (region == nullptr)
            continue;
        auto* mod = region->getAudioModification();
        if (mod == nullptr)
            continue;
        if (auto* source = mod->getAudioSource())
        {
            if (source->isSampleAccessEnabled())
            {
                activeSources.insert (source);
                if (sourceReaders.find (source) == sourceReaders.end())
                    sourceReaders.emplace (source, std::make_unique<juce::ARAAudioSourceReader> (source));
            }
        }
    }

    for (auto it = sourceReaders.begin(); it != sourceReaders.end();)
    {
        if (activeSources.find (it->first) == activeSources.end())
            it = sourceReaders.erase (it);
        else
            ++it;
    }
}

void MelodyneARAPlaybackRenderer::releaseResources()
{
    sourceReaders.clear();
    tempReadBuffer.setSize (0, 0);
}

bool MelodyneARAPlaybackRenderer::processBlock (juce::AudioBuffer<float>& buffer,
                                                juce::AudioProcessor::Realtime,
                                                const juce::AudioPlayHead::PositionInfo& positionInfo) noexcept
{
    const auto numSamples = buffer.getNumSamples();
    const auto numChannels = buffer.getNumChannels();
    buffer.clear();

    const auto timeInSamplesOpt = positionInfo.getTimeInSamples();
    if (! timeInSamplesOpt.hasValue() || ! positionInfo.getIsPlaying())
        return true;

    const auto blockStartSample = *timeInSamplesOpt;
    const auto blockEndSample = blockStartSample + numSamples;
    const void* myKey = static_cast<const void*> (this);

    auto* controller = getMelodyneController();
    const auto edited = (controller != nullptr && ! controller->isBypassed (myKey))
                            ? controller->getEditedAudio (myKey)
                            : std::shared_ptr<const RenderedEditBuffer> {};

    // 1. If edited audio was committed for THIS renderer and aligned to the timeline,
    //    render it directly once across the block (avoids doubling on overlapping clips).
    if (edited != nullptr && edited->alignedToTimeline
        && edited->audio.getNumSamples() > 0 && edited->sampleRate > 0.0)
    {
        const double ratio = edited->sampleRate / currentSampleRate;
        const double blockStartSec = static_cast<double> (blockStartSample) / currentSampleRate;
        const double relStartSec = blockStartSec - edited->timelineOffsetSec;
        const auto srcChCount = edited->audio.getNumChannels();
        const auto srcLen = edited->audio.getNumSamples();

        for (int i = 0; i < numSamples; ++i)
        {
            const double srcPos = relStartSec * edited->sampleRate + static_cast<double> (i) * ratio;
            if (srcPos < 0.0)
                continue;
            const int idx0 = static_cast<int> (srcPos);
            if (idx0 >= srcLen)
                break;
            const int idx1 = juce::jmin (srcLen - 1, idx0 + 1);
            const float frac = static_cast<float> (srcPos - static_cast<double> (idx0));

            for (int ch = 0; ch < numChannels; ++ch)
            {
                const auto* srcData = edited->audio.getReadPointer (ch % srcChCount);
                buffer.setSample (ch, i, srcData[idx0] + (srcData[idx1] - srcData[idx0]) * frac);
            }
        }
        return true;
    }

    for (const auto* region : getPlaybackRegions())
    {
        if (region == nullptr)
            continue;
        const auto regionStart = region->getStartInPlaybackSamples (currentSampleRate);
        const auto regionEnd = region->getEndInPlaybackSamples (currentSampleRate);

        const auto overlapStart = juce::jmax (blockStartSample, regionStart);
        const auto overlapEnd = juce::jmin (blockEndSample, regionEnd);
        if (overlapEnd <= overlapStart)
            continue;

        const auto destOffset = static_cast<int> (overlapStart - blockStartSample);
        const auto count = static_cast<int> (overlapEnd - overlapStart);
        const auto offsetInRegion = overlapStart - regionStart;

        // 1b. Unaligned fallback edited buffer (when source was read before regions existed)
        if (edited != nullptr && ! edited->alignedToTimeline
            && edited->audio.getNumSamples() > 0 && edited->sampleRate > 0.0)
        {
            const double ratio = edited->sampleRate / currentSampleRate;
            const auto srcChCount = edited->audio.getNumChannels();
            const auto srcLen = edited->audio.getNumSamples();

            for (int i = 0; i < count; ++i)
            {
                const double srcPos = static_cast<double> (offsetInRegion + i) * ratio;
                if (srcPos < 0.0)
                    continue;
                const int idx0 = static_cast<int> (srcPos);
                if (idx0 >= srcLen)
                    break;
                const int idx1 = juce::jmin (srcLen - 1, idx0 + 1);
                const float frac = static_cast<float> (srcPos - static_cast<double> (idx0));

                for (int ch = 0; ch < numChannels; ++ch)
                {
                    const auto* srcData = edited->audio.getReadPointer (ch % srcChCount);
                    buffer.addSample (ch, destOffset + i, srcData[idx0] + (srcData[idx1] - srcData[idx0]) * frac);
                }
            }
            continue;
        }

        // 2. Otherwise stream the original host ARA audio source transparently
        auto* mod = region->getAudioModification();
        if (mod == nullptr)
            continue;
        auto* source = mod->getAudioSource();
        if (source == nullptr || ! source->isSampleAccessEnabled())
            continue;

        auto it = sourceReaders.find (source);
        if (it == sourceReaders.end())
            continue;

        auto& reader = *it->second;
        const double srcSr = reader.sampleRate > 0.0 ? reader.sampleRate : currentSampleRate;
        const double ratio = srcSr / currentSampleRate;
        const auto startInModSec = region->getStartInAudioModificationTime();
        const auto srcStart = static_cast<juce::int64> (std::llround (
            startInModSec * srcSr + static_cast<double> (offsetInRegion) * ratio));

        if (count <= tempReadBuffer.getNumSamples())
        {
            tempReadBuffer.clear (0, count);
            if (reader.read (&tempReadBuffer, 0, count, srcStart, true, true))
            {
                for (int ch = 0; ch < numChannels; ++ch)
                {
                    const int srcCh = ch % juce::jmax (1, static_cast<int> (reader.numChannels));
                    buffer.addFrom (ch, destOffset, tempReadBuffer, srcCh, 0, count);
                }
            }
        }
    }

    return true;
}

//==============================================================================
// MelodyneARADocumentController
//==============================================================================

juce::ARAPlaybackRenderer* MelodyneARADocumentController::doCreatePlaybackRenderer()
{
    return new MelodyneARAPlaybackRenderer (getDocumentController());
}

void MelodyneARADocumentController::setEditedAudio (const void* trackKey,
                                                    std::shared_ptr<const RenderedEditBuffer> nextBuffer,
                                                    const juce::String& projectJson)
{
    const juce::SpinLock::ScopedLockType lock (stateLock);
    bool updated = false;
    for (auto& entry : trackEdits)
    {
        if (entry.key == trackKey)
        {
            entry.buffer = std::move (nextBuffer);
            updated = true;
            break;
        }
    }
    if (! updated)
        trackEdits.push_back ({ trackKey, std::move (nextBuffer), false });

    if (projectJson.isNotEmpty() && trackEdits.size() == 1)
        savedProjectJson = projectJson;
}

void MelodyneARADocumentController::clearEditedAudio (const void* trackKey)
{
    const juce::SpinLock::ScopedLockType lock (stateLock);
    for (auto& entry : trackEdits)
    {
        if (entry.key == trackKey)
        {
            entry.buffer.reset();
            break;
        }
    }
}

std::shared_ptr<const RenderedEditBuffer> MelodyneARADocumentController::getEditedAudio (const void* trackKey) const noexcept
{
    const juce::SpinLock::ScopedTryLockType lock (stateLock);
    if (! lock.isLocked())
        return {};
    for (const auto& entry : trackEdits)
    {
        if (entry.key == trackKey)
            return entry.buffer;
    }
    // Single uncommitted fallback if audio was pushed before renderer pointer was assigned
    if (trackEdits.size() == 1 && trackEdits[0].key == nullptr)
        return trackEdits[0].buffer;
    return {};
}

bool MelodyneARADocumentController::hasEditedAudio (const void* trackKey) const noexcept
{
    const juce::SpinLock::ScopedLockType lock (stateLock);
    for (const auto& entry : trackEdits)
    {
        if (entry.key == trackKey)
            return entry.buffer != nullptr && entry.buffer->audio.getNumSamples() > 0;
    }
    return false;
}

void MelodyneARADocumentController::setBypass (const void* trackKey, bool shouldBypass)
{
    const juce::SpinLock::ScopedLockType lock (stateLock);
    for (auto& entry : trackEdits)
    {
        if (entry.key == trackKey)
        {
            entry.bypassed = shouldBypass;
            return;
        }
    }
    trackEdits.push_back ({ trackKey, {}, shouldBypass });
}

bool MelodyneARADocumentController::isBypassed (const void* trackKey) const noexcept
{
    const juce::SpinLock::ScopedTryLockType lock (stateLock);
    if (! lock.isLocked())
        return false;
    for (const auto& entry : trackEdits)
    {
        if (entry.key == trackKey)
            return entry.bypassed;
    }
    return false;
}

juce::String MelodyneARADocumentController::getSavedProjectJson() const
{
    const juce::SpinLock::ScopedLockType lock (stateLock);
    return savedProjectJson;
}

void MelodyneARADocumentController::didUpdateAudioSourceProperties (juce::ARAAudioSource*) noexcept
{
    sourceRevision.fetch_add (1, std::memory_order_release);
}

void MelodyneARADocumentController::didEnableAudioSourceSamplesAccess (juce::ARAAudioSource*, bool isEnabled) noexcept
{
    if (isEnabled)
        sourceRevision.fetch_add (1, std::memory_order_release);
}

bool MelodyneARADocumentController::doRestoreObjectsFromStream (juce::ARAInputStream& input,
                                                                const juce::ARARestoreObjectsFilter*)
{
    const auto text = input.readEntireStreamAsString();
    if (text.isNotEmpty())
    {
        const juce::SpinLock::ScopedLockType lock (stateLock);
        savedProjectJson = text;
    }
    return true;
}

bool MelodyneARADocumentController::doStoreObjectsToStream (juce::ARAOutputStream& output,
                                                            const juce::ARAStoreObjectsFilter*)
{
    juce::String jsonCopy;
    {
        const juce::SpinLock::ScopedLockType lock (stateLock);
        jsonCopy = savedProjectJson;
    }
    if (jsonCopy.isNotEmpty())
        return output.writeText (jsonCopy, false, false, nullptr);
    return true;
}

AraSourceInfo MelodyneARADocumentController::inspectPrimarySource (juce::ARAPlaybackRenderer* preferredRenderer)
{
    auto* doc = getDocument();
    if (doc == nullptr)
        return {};

    const void* cacheKeyPtr = static_cast<const void*> (preferredRenderer);
    uint64_t key = hashMix (0xcbf29ce484222325ULL, getSourceRevision());
    key = hashMix (key, reinterpret_cast<uintptr_t> (preferredRenderer));

    juce::ARAAudioSource* firstEnabledSource = nullptr;
    bool usingRegions = false;
    juce::int64 minStart48 = std::numeric_limits<juce::int64>::max();
    juce::int64 maxEnd48 = 0;
    size_t regionCount = 0;

    if (preferredRenderer != nullptr)
    {
        const auto& regions = preferredRenderer->getPlaybackRegions();
        for (const auto* region : regions)
        {
            if (region == nullptr)
                continue;
            auto* mod = region->getAudioModification();
            auto* src = mod != nullptr ? mod->getAudioSource() : nullptr;
            const bool enabled = src != nullptr && src->isSampleAccessEnabled();
            const auto rs = region->getStartInPlaybackSamples (48000.0);
            const auto re = region->getEndInPlaybackSamples (48000.0);
            key = hashMix (key, reinterpret_cast<uintptr_t> (region));
            key = hashMix (key, reinterpret_cast<uintptr_t> (src));
            key = hashMix (key, static_cast<uint64_t> (enabled ? 1 : 0));
            key = hashMix (key, static_cast<uint64_t> (rs));
            key = hashMix (key, static_cast<uint64_t> (re));
            if (enabled)
            {
                if (firstEnabledSource == nullptr)
                    firstEnabledSource = src;
                if (re > rs)
                {
                    minStart48 = juce::jmin (minStart48, rs);
                    maxEnd48 = juce::jmax (maxEnd48, re);
                    ++regionCount;
                    usingRegions = true;
                }
            }
        }
    }

    if (! usingRegions)
    {
        const auto& sources = doc->getAudioSources();
        for (auto* src : sources)
        {
            if (src == nullptr)
                continue;
            const bool enabled = src->isSampleAccessEnabled();
            key = hashMix (key, reinterpret_cast<uintptr_t> (src));
            key = hashMix (key, static_cast<uint64_t> (enabled ? 1 : 0));
            if (enabled && firstEnabledSource == nullptr)
                firstEnabledSource = src;
        }
    }

    if (firstEnabledSource == nullptr)
    {
        inspectCache.erase (cacheKeyPtr);
        return {};
    }

    if (key == 0)
        key = 1;

    auto it = inspectCache.find (cacheKeyPtr);
    if (it != inspectCache.end() && it->second.key == key && it->second.info.hasSource)
        return it->second.info;

    AraSourceInfo info;
    juce::ARAAudioSourceReader reader (firstEnabledSource);
    const double sr = reader.sampleRate > 0.0 ? reader.sampleRate : 48000.0;

    double durSec = 0.0;
    if (usingRegions && maxEnd48 > minStart48)
        durSec = static_cast<double> (maxEnd48 - minStart48) / 48000.0;
    else if (reader.lengthInSamples > 0)
        durSec = static_cast<double> (reader.lengthInSamples) / sr;

    durSec = juce::jmin (durSec, kMaxDurationSec);
    if (durSec <= 0.01)
    {
        inspectCache.erase (cacheKeyPtr);
        return {};
    }

    const auto parsedName = extractAraName (firstEnabledSource->getName());
    info.hasSource = true;
    info.signature = key;
    info.name = parsedName.isNotEmpty()
                    ? (regionCount > 1 ? parsedName + " (" + juce::String (static_cast<int> (regionCount)) + ")" : parsedName)
                    : "ARA Audio";
    info.sampleRate = sr;
    info.durationSec = durSec;

    inspectCache[cacheKeyPtr] = { key, info };
    return info;
}

bool MelodyneARADocumentController::renderPrimarySourceToWavBytes (juce::ARAPlaybackRenderer* preferredRenderer,
                                                                   juce::MemoryBlock& outWav,
                                                                   AraSourceInfo& outInfo,
                                                                   double& outTimelineOffsetSec,
                                                                   bool& outAlignedToTimeline)
{
    outWav.reset();
    outTimelineOffsetSec = 0.0;
    outAlignedToTimeline = false;

    outInfo = inspectPrimarySource (preferredRenderer);
    if (! outInfo.hasSource)
        return false;

    auto* doc = getDocument();
    if (doc == nullptr)
        return false;

    std::vector<const juce::ARAPlaybackRegion*> enabledRegions;
    if (preferredRenderer != nullptr)
    {
        for (const auto* region : preferredRenderer->getPlaybackRegions())
        {
            if (region == nullptr)
                continue;
            auto* mod = region->getAudioModification();
            auto* src = mod != nullptr ? mod->getAudioSource() : nullptr;
            if (src != nullptr && src->isSampleAccessEnabled())
                enabledRegions.push_back (region);
        }
    }

    constexpr int kChunkSize = 65536;

    if (! enabledRegions.empty())
    {
        auto* firstSrc = enabledRegions.front()->getAudioModification()->getAudioSource();
        juce::ARAAudioSourceReader firstReader (firstSrc);
        const double sr = firstReader.sampleRate > 0.0 ? firstReader.sampleRate : 48000.0;
        int numCh = juce::jlimit (1, 2, static_cast<int> (firstReader.numChannels));

        juce::int64 minStart = std::numeric_limits<juce::int64>::max();
        juce::int64 maxEnd = 0;
        for (const auto* r : enabledRegions)
        {
            minStart = juce::jmin (minStart, r->getStartInPlaybackSamples (sr));
            maxEnd = juce::jmax (maxEnd, r->getEndInPlaybackSamples (sr));
            auto* s = r->getAudioModification()->getAudioSource();
            if (s != nullptr && s != firstSrc)
            {
                juce::ARAAudioSourceReader tmpR (s);
                numCh = juce::jmax (numCh, juce::jlimit (1, 2, static_cast<int> (tmpR.numChannels)));
            }
        }

        const juce::int64 maxSamples = static_cast<juce::int64> (sr * kMaxDurationSec);
        const juce::int64 totalSamples = juce::jmin (maxEnd - minStart, maxSamples);
        if (totalSamples > 0)
        {
            juce::AudioBuffer<float> pcm (numCh, static_cast<int> (totalSamples));
            pcm.clear();
            juce::AudioBuffer<float> chunk (numCh, kChunkSize);

            std::map<juce::ARAAudioSource*, std::unique_ptr<juce::ARAAudioSourceReader>> readers;
            bool anyRead = false;

            for (const auto* r : enabledRegions)
            {
                auto* src = r->getAudioModification()->getAudioSource();
                if (src == nullptr)
                    continue;
                auto it = readers.find (src);
                if (it == readers.end())
                    it = readers.emplace (src, std::make_unique<juce::ARAAudioSourceReader> (src)).first;
                auto& reader = *it->second;
                const double srcSr = reader.sampleRate > 0.0 ? reader.sampleRate : sr;
                const int readerCh = juce::jmax (1, static_cast<int> (reader.numChannels));

                const juce::int64 rStart = r->getStartInPlaybackSamples (sr);
                const juce::int64 rEnd = r->getEndInPlaybackSamples (sr);
                const juce::int64 destStart = juce::jmax<juce::int64> (0, rStart - minStart);
                const juce::int64 destEnd = juce::jmin<juce::int64> (totalSamples, rEnd - minStart);
                if (destEnd <= destStart)
                    continue;

                const juce::int64 modStartSample = static_cast<juce::int64> (
                    std::llround (r->getStartInAudioModificationTime() * srcSr));
                const double ratio = srcSr / sr;

                juce::int64 pos = destStart;
                while (pos < destEnd)
                {
                    const int count = static_cast<int> (juce::jmin<juce::int64> (kChunkSize, destEnd - pos));
                    const juce::int64 offsetInReg = (minStart + pos) - rStart;
                    const juce::int64 srcPos = modStartSample + static_cast<juce::int64> (std::llround (offsetInReg * ratio));
                    chunk.clear (0, count);
                    if (reader.read (&chunk, 0, count, srcPos, true, numCh > 1))
                    {
                        anyRead = true;
                        for (int ch = 0; ch < numCh; ++ch)
                            pcm.addFrom (ch, static_cast<int> (pos), chunk, ch % readerCh, 0, count);
                    }
                    pos += count;
                }
            }

            if (anyRead && writeBufferAsWav16 (pcm, sr, outWav))
            {
                outInfo.sampleRate = sr;
                outInfo.durationSec = static_cast<double> (totalSamples) / sr;
                outTimelineOffsetSec = static_cast<double> (minStart) / sr;
                outAlignedToTimeline = true;
                return true;
            }
        }
    }

    // Fallback: read first enabled document audio source directly from sample 0
    for (auto* source : doc->getAudioSources())
    {
        if (source == nullptr || ! source->isSampleAccessEnabled())
            continue;

        juce::ARAAudioSourceReader reader (source);
        const double sr = reader.sampleRate > 0.0 ? reader.sampleRate : 48000.0;
        const int numCh = juce::jlimit (1, 2, static_cast<int> (reader.numChannels));
        const juce::int64 maxSamples = static_cast<juce::int64> (sr * kMaxDurationSec);
        const juce::int64 totalSamples = juce::jmin (reader.lengthInSamples, maxSamples);
        if (totalSamples <= 0)
            continue;

        juce::AudioBuffer<float> pcm (numCh, static_cast<int> (totalSamples));
        pcm.clear();

        bool ok = true;
        juce::int64 pos = 0;
        while (pos < totalSamples)
        {
            const int count = static_cast<int> (juce::jmin<juce::int64> (kChunkSize, totalSamples - pos));
            if (! reader.read (&pcm, static_cast<int> (pos), count, pos, true, numCh > 1))
            {
                ok = false;
                break;
            }
            pos += count;
        }
        if (! ok)
            continue;

        if (! writeBufferAsWav16 (pcm, sr, outWav))
            continue;

        const auto parsedName = extractAraName (source->getName());
        outInfo.name = parsedName.isNotEmpty() ? parsedName : "ARA Audio";
        outInfo.sampleRate = sr;
        outInfo.durationSec = static_cast<double> (totalSamples) / sr;
        outTimelineOffsetSec = 0.0;
        outAlignedToTimeline = false;
        return true;
    }

    return false;
}

const ARA::ARAFactory* JUCE_CALLTYPE createARAFactory()
{
    return juce::ARADocumentControllerSpecialisation::createARAFactory<MelodyneARADocumentController>();
}

#endif
