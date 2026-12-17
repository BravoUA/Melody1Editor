#include "ARADocumentController.h"
#include <cmath>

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

    if (sourceReaders.empty())
    {
        for (const auto* region : getPlaybackRegions())
        {
            if (auto* source = region->getAudioModification()->getAudioSource())
            {
                if (source->isSampleAccessEnabled() && sourceReaders.find (source) == sourceReaders.end())
                {
                    sourceReaders.emplace (source, std::make_unique<juce::ARAAudioSourceReader> (source));
                }
            }
        }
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

    auto* controller = getMelodyneController();
    const auto edited = (controller != nullptr && ! controller->isBypassed())
                            ? controller->getEditedAudio()
                            : std::shared_ptr<const RenderedEditBuffer> {};

    for (const auto* region : getPlaybackRegions())
    {
        const auto regionStart = region->getStartInPlaybackSamples (currentSampleRate);
        const auto regionEnd = region->getEndInPlaybackSamples (currentSampleRate);

        const auto overlapStart = juce::jmax (blockStartSample, regionStart);
        const auto overlapEnd = juce::jmin (blockEndSample, regionEnd);
        if (overlapEnd <= overlapStart)
            continue;

        const auto destOffset = static_cast<int> (overlapStart - blockStartSample);
        const auto count = static_cast<int> (overlapEnd - overlapStart);
        const auto offsetInRegion = overlapStart - regionStart;

        // 1. If edited audio was committed from the Melodyne DNA editor, play it in sync
        if (edited != nullptr && edited->audio.getNumSamples() > 0 && edited->sampleRate > 0.0)
        {
            const double ratio = edited->sampleRate / currentSampleRate;
            const auto srcChCount = edited->audio.getNumChannels();
            const auto srcLen = edited->audio.getNumSamples();

            for (int i = 0; i < count; ++i)
            {
                const double srcPos = static_cast<double> (offsetInRegion + i) * ratio;
                const int idx0 = static_cast<int> (srcPos);
                if (idx0 < 0 || idx0 >= srcLen)
                    continue;
                const int idx1 = juce::jmin (srcLen - 1, idx0 + 1);
                const float frac = static_cast<float> (srcPos - static_cast<double> (idx0));

                for (int ch = 0; ch < numChannels; ++ch)
                {
                    const auto* srcData = edited->audio.getReadPointer (ch % srcChCount);
                    const float s = srcData[idx0] + (srcData[idx1] - srcData[idx0]) * frac;
                    buffer.addSample (ch, destOffset + i, s);
                }
            }
            continue;
        }

        // 2. Otherwise stream the original host ARA audio source transparently
        auto* source = region->getAudioModification()->getAudioSource();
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

void MelodyneARADocumentController::setEditedAudio (std::shared_ptr<const RenderedEditBuffer> nextBuffer,
                                                    const juce::String& projectJson)
{
    const juce::SpinLock::ScopedLockType lock (stateLock);
    editedBuffer = std::move (nextBuffer);
    savedProjectJson = projectJson;
}

std::shared_ptr<const RenderedEditBuffer> MelodyneARADocumentController::getEditedAudio() const noexcept
{
    const juce::SpinLock::ScopedLockType lock (stateLock);
    return editedBuffer;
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

bool MelodyneARADocumentController::readPrimarySourceAsWavBase64 (juce::String& outName,
                                                                   double& outSampleRate,
                                                                   double& outDurationSec,
                                                                   juce::String& outWavBase64)
{
    const auto& sources = getDocument()->getAudioSources();
    for (auto* source : sources)
    {
        if (source == nullptr || ! source->isSampleAccessEnabled())
            continue;

        juce::ARAAudioSourceReader reader (source);
        const double sr = reader.sampleRate > 0.0 ? reader.sampleRate : 48000.0;
        const int numCh = juce::jlimit (1, 2, static_cast<int> (reader.numChannels));
        const juce::int64 maxSamples = static_cast<juce::int64> (sr * 45.0);
        const juce::int64 totalSamples = juce::jmin (reader.lengthInSamples, maxSamples);
        if (totalSamples <= 0)
            continue;

        juce::AudioBuffer<float> pcm (numCh, static_cast<int> (totalSamples));
        pcm.clear();
        if (! reader.read (&pcm, 0, static_cast<int> (totalSamples), 0, true, numCh > 1))
            continue;

        juce::MemoryBlock wavBlock;
        {
            juce::WavAudioFormat wavFormat;
            auto memStream = std::make_unique<juce::MemoryOutputStream> (wavBlock, false);
            std::unique_ptr<juce::AudioFormatWriter> writer (
                wavFormat.createWriterFor (memStream.release(), sr, static_cast<unsigned int> (numCh), 16, {}, 0));
            if (writer == nullptr)
                continue;
            writer->writeFromAudioSampleBuffer (pcm, 0, pcm.getNumSamples());
        }

        auto extractName = [] (const auto& prop) -> juce::String {
            using T = std::decay_t<decltype (prop)>;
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
        };
        const auto parsedName = extractName (source->getName());
        outName = parsedName.isNotEmpty() ? parsedName : "REAPER ARA Clip";
        outSampleRate = sr;
        outDurationSec = static_cast<double> (totalSamples) / sr;
        outWavBase64 = wavBlock.toBase64Encoding();
        return true;
    }

    return false;
}

const ARA::ARAFactory* JUCE_CALLTYPE createARAFactory()
{
    return juce::ARADocumentControllerSpecialisation::createARAFactory<MelodyneARADocumentController>();
}
