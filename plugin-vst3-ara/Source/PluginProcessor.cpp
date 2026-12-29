#include "PluginProcessor.h"
#include "PluginEditor.h"
#include <cmath>

namespace
{
bool isSafeCacheId (const juce::String& id)
{
    return id.length() >= 16 && id.length() <= 80 && id.containsOnly ("0123456789abcdefABCDEF-_");
}

juce::File getCacheDirectory()
{
    auto dir = juce::File::getSpecialLocation (juce::File::userApplicationDataDirectory)
                   .getChildFile ("BravoUA")
                   .getChildFile ("New_Melodyne")
                   .getChildFile ("Cache");
    if (! dir.exists())
        dir.createDirectory();
    return dir;
}

/**
 * Decodes standard RFC-4648 base64 (or URL-safe base64) into `dest`.
 * NOTE: juce::MemoryBlock::fromBase64Encoding uses JUCE's proprietary "<len>." format
 * and MUST NOT be used for JavaScript btoa() output.
 */
bool appendStandardBase64 (const juce::String& b64, juce::MemoryBlock& dest, bool urlSafe = false)
{
    if (b64.isEmpty())
        return true;

    juce::String s = b64;
    if (urlSafe)
    {
        s = s.replaceCharacter ('-', '+').replaceCharacter ('_', '/');
        while ((s.length() & 3) != 0)
            s += '=';
    }

    juce::MemoryOutputStream out (dest, true);
    return juce::Base64::convertFromBase64 (out, s);
}

bool encodeBufferToWav16 (const juce::AudioBuffer<float>& buf, double sr, juce::MemoryBlock& outWav)
{
    outWav.reset();
    if (buf.getNumSamples() <= 0 || buf.getNumChannels() <= 0)
        return false;
    juce::WavAudioFormat wavFormat;
    auto stream = std::make_unique<juce::MemoryOutputStream> (outWav, false);
    std::unique_ptr<juce::AudioFormatWriter> writer (
        wavFormat.createWriterFor (stream.release(), sr > 0.0 ? sr : 48000.0,
                                   static_cast<unsigned int> (buf.getNumChannels()), 16, {}, 0));
    if (writer == nullptr)
        return false;
    return writer->writeFromAudioSampleBuffer (buf, 0, buf.getNumSamples());
}
} // namespace

MelodyneAudioProcessor::MelodyneAudioProcessor()
    : AudioProcessor (BusesProperties()
                          .withInput ("Input", juce::AudioChannelSet::stereo(), true)
                          .withOutput ("Output", juce::AudioChannelSet::stereo(), true))
{
    transferRing.clear();
}

MelodyneAudioProcessor::~MelodyneAudioProcessor()
{
    aliveFlag->store (false, std::memory_order_release);
    stopTimer();
}

void MelodyneAudioProcessor::updateTimerRunning()
{
    bool needTimer = transferArmed.load (std::memory_order_acquire);
    if (! needTimer)
    {
        const juce::SpinLock::ScopedLockType lock (nonAraLock);
        needTimer = (pendingRestoredAraBuffer != nullptr);
    }

    auto* mm = juce::MessageManager::getInstanceWithoutCreating();
    if (mm == nullptr)
        return;

    if (! mm->isThisTheMessageThread())
    {
        auto alive = aliveFlag;
        juce::MessageManager::callAsync ([this, alive] {
            if (! alive->load (std::memory_order_acquire))
                return;
            bool active = transferArmed.load (std::memory_order_acquire);
            if (! active)
            {
                const juce::SpinLock::ScopedLockType lock (nonAraLock);
                active = (pendingRestoredAraBuffer != nullptr);
            }
            if (active && ! isTimerRunning())
                startTimerHz (30);
            else if (! active && isTimerRunning())
                stopTimer();
        });
        return;
    }

    if (needTimer && ! isTimerRunning())
        startTimerHz (30);
    else if (! needTimer && isTimerRunning())
        stopTimer();
}

void MelodyneAudioProcessor::timerCallback()
{
    if (transferArmed.load (std::memory_order_acquire))
        drainTransferFifo();

    attachPendingRestoredToAra (nullptr);
    updateTimerRunning();
}

void MelodyneAudioProcessor::prepareToPlay (double sampleRate, int samplesPerBlock)
{
    currentSampleRate = sampleRate > 0.0 ? sampleRate : 48000.0;
#if JucePlugin_Enable_ARA
    prepareToPlayForARA (sampleRate, samplesPerBlock, getMainBusNumOutputChannels(), getProcessingPrecision());
    attachPendingRestoredToAra (nullptr);
#else
    juce::ignoreUnused (samplesPerBlock);
#endif
}

void MelodyneAudioProcessor::releaseResources()
{
#if JucePlugin_Enable_ARA
    releaseResourcesForARA();
#endif
}

bool MelodyneAudioProcessor::isBusesLayoutSupported (const BusesLayout& layouts) const
{
    const auto out = layouts.getMainOutputChannelSet();
    if (out != juce::AudioChannelSet::mono() && out != juce::AudioChannelSet::stereo())
        return false;
    const auto in = layouts.getMainInputChannelSet();
    return in == out
        || in == juce::AudioChannelSet::disabled()
        || (in == juce::AudioChannelSet::mono() && out == juce::AudioChannelSet::stereo());
}

double MelodyneAudioProcessor::getTailLengthSeconds() const
{
#if JucePlugin_Enable_ARA
    double tail = 0.0;
    if (getTailLengthSecondsForARA (tail))
        return tail;
#endif
    return 0.0;
}

bool MelodyneAudioProcessor::isAraActive() const noexcept
{
#if JucePlugin_Enable_ARA
    return isBoundToARA();
#else
    return false;
#endif
}

const void* MelodyneAudioProcessor::getTrackEditKey() const noexcept
{
#if JucePlugin_Enable_ARA
    if (auto* pr = getPlaybackRenderer())
        return static_cast<const void*> (pr);
#endif
    return static_cast<const void*> (this);
}

bool MelodyneAudioProcessor::captureTransferIfArmed (const juce::AudioBuffer<float>& buffer) noexcept
{
    if (! transferArmed.load (std::memory_order_acquire))
        return false;

    const bool playingNow = hostPlaying.load (std::memory_order_relaxed);
    const double timeNowSec = hostTimeSec.load (std::memory_order_relaxed);
    const int n = buffer.getNumSamples();
    if (n <= 0)
        return true;

    bool shouldCapture = playingNow;
    if (! shouldCapture)
    {
        if (transferRecording.load (std::memory_order_relaxed) && ! transferSeenPlay.load (std::memory_order_relaxed))
            shouldCapture = true;
        else if (! transferRecording.load (std::memory_order_relaxed) && buffer.getMagnitude (0, n) > 0.0001f)
            shouldCapture = true;
    }

    if (shouldCapture)
    {
        if (playingNow)
            transferSeenPlay.store (true, std::memory_order_relaxed);

        bool expected = false;
        if (transferRecording.compare_exchange_strong (expected, true, std::memory_order_acq_rel))
        {
            transferStartSec.store (timeNowSec, std::memory_order_relaxed);
            transferSampleRate.store (currentSampleRate, std::memory_order_relaxed);
            transferChannels.store (juce::jlimit (1, 2, buffer.getNumChannels()), std::memory_order_relaxed);
        }

        const auto scope = transferFifo.write (n);
        const float* srcL = buffer.getNumChannels() > 0 ? buffer.getReadPointer (0) : nullptr;
        const float* srcR = buffer.getNumChannels() > 1 ? buffer.getReadPointer (1) : srcL;
        if (srcL != nullptr)
        {
            auto* dstL = transferRing.getWritePointer (0);
            auto* dstR = transferRing.getWritePointer (1);
            if (scope.blockSize1 > 0)
            {
                juce::FloatVectorOperations::copy (dstL + scope.startIndex1, srcL, scope.blockSize1);
                juce::FloatVectorOperations::copy (dstR + scope.startIndex1, srcR, scope.blockSize1);
            }
            if (scope.blockSize2 > 0)
            {
                juce::FloatVectorOperations::copy (dstL + scope.startIndex2, srcL + scope.blockSize1, scope.blockSize2);
                juce::FloatVectorOperations::copy (dstR + scope.startIndex2, srcR + scope.blockSize1, scope.blockSize2);
            }
        }
    }

    return true;
}

void MelodyneAudioProcessor::processBlock (juce::AudioBuffer<float>& buffer, juce::MidiBuffer& midiMessages)
{
    juce::ScopedNoDenormals noDenormals;
    juce::ignoreUnused (midiMessages);

    if (auto* ph = getPlayHead())
    {
        if (const auto pos = ph->getPosition())
        {
            hostPlaying.store (pos->getIsPlaying(), std::memory_order_relaxed);
            if (const auto sec = pos->getTimeInSeconds())
                hostTimeSec.store (*sec, std::memory_order_relaxed);
            if (const auto bpm = pos->getBpm())
            {
                if (*bpm >= 30.0 && *bpm <= 300.0)
                {
                    hostBpm.store (*bpm, std::memory_order_relaxed);
                    hostHasTempo.store (true, std::memory_order_relaxed);
                }
            }
            if (const auto sig = pos->getTimeSignature())
            {
                if (sig->numerator >= 1 && sig->numerator <= 16 && sig->denominator >= 1 && sig->denominator <= 16)
                {
                    hostTimeSigNum.store (sig->numerator, std::memory_order_relaxed);
                    hostTimeSigDen.store (sig->denominator, std::memory_order_relaxed);
                    hostHasTimeSig.store (true, std::memory_order_relaxed);
                }
            }
        }
        else
        {
            hostPlaying.store (false, std::memory_order_relaxed);
        }
    }
    else
    {
        hostPlaying.store (false, std::memory_order_relaxed);
    }

#if JucePlugin_Enable_ARA
    const auto realtime = isNonRealtime() ? juce::AudioProcessor::Realtime::no
                                          : juce::AudioProcessor::Realtime::yes;
    if (processBlockForARA (buffer, realtime, getPlayHead()))
    {
        captureTransferIfArmed (buffer);
        return;
    }
#endif

    // While Transfer is armed on a regular VST3/AUv3 insert, capture dry input and pass it through untouched
    if (captureTransferIfArmed (buffer))
        return;

    // Non-ARA playback: play committed edited buffer aligned to its capture/timeline position
    if (isBypassed() || ! hostPlaying.load (std::memory_order_relaxed))
        return;

    std::shared_ptr<const RenderedEditBuffer> edited;
    {
        const juce::SpinLock::ScopedTryLockType lock (nonAraLock);
        if (lock.isLocked())
            edited = nonAraEditedBuffer;
    }

    if (edited == nullptr || edited->audio.getNumSamples() <= 0 || edited->sampleRate <= 0.0)
        return;

    const auto numSamples = buffer.getNumSamples();
    const auto numChannels = buffer.getNumChannels();
    const double startSec = hostTimeSec.load (std::memory_order_relaxed);
    const double relStartSec = startSec - (edited->alignedToTimeline ? edited->timelineOffsetSec : 0.0);
    const double ratio = edited->sampleRate / currentSampleRate;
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
            const auto* src = edited->audio.getReadPointer (ch % srcChCount);
            buffer.setSample (ch, i, src[idx0] + (src[idx1] - src[idx0]) * frac);
        }
    }
}

void MelodyneAudioProcessor::drainFifoSamples (bool appendToCapture)
{
    const int ready = transferFifo.getNumReady();
    if (ready <= 0)
        return;

    const auto scope = transferFifo.read (ready);
    if (! appendToCapture)
        return;

    const double sr = transferSampleRate.load (std::memory_order_relaxed);
    const size_t maxSamples = static_cast<size_t> (sr * kMaxDurationSec);

    auto appendRange = [&] (int startIdx, int count) {
        if (count <= 0 || captureL.size() >= maxSamples)
            return;
        const size_t toCopy = juce::jmin (static_cast<size_t> (count), maxSamples - captureL.size());
        const float* rL = transferRing.getReadPointer (0, startIdx);
        const float* rR = transferRing.getReadPointer (1, startIdx);
        captureL.insert (captureL.end(), rL, rL + toCopy);
        captureR.insert (captureR.end(), rR, rR + toCopy);
    };

    appendRange (scope.startIndex1, scope.blockSize1);
    appendRange (scope.startIndex2, scope.blockSize2);
    if (sr > 0.0)
        liveTransferDurSec.store (static_cast<double> (captureL.size()) / sr, std::memory_order_relaxed);
}

void MelodyneAudioProcessor::startTransfer()
{
    {
        const juce::ScopedLock dl (transferDrainLock);
        transferArmed.store (false, std::memory_order_release);
        transferRecording.store (false, std::memory_order_release);
        transferSeenPlay.store (false, std::memory_order_release);
        drainFifoSamples (false);

        captureL.clear();
        captureR.clear();
        liveTransferDurSec.store (0.0, std::memory_order_relaxed);
        transferSampleRate.store (currentSampleRate > 0.0 ? currentSampleRate : 48000.0, std::memory_order_relaxed);
        transferChannels.store (2, std::memory_order_relaxed);
        transferStartSec.store (hostTimeSec.load (std::memory_order_relaxed), std::memory_order_relaxed);

        transferArmed.store (true, std::memory_order_release);
    }
    updateTimerRunning();
}

void MelodyneAudioProcessor::stopTransfer()
{
    juce::MemoryBlock wav;
    bool wrote = false;
    double sr = 48000.0;
    double durSec = 0.0;
    int numCh = 2;
    size_t total = 0;

    {
        const juce::ScopedLock dl (transferDrainLock);
        const bool wasArmed = transferArmed.load (std::memory_order_acquire);
        const bool wasRecording = transferRecording.load (std::memory_order_acquire);
        if (wasArmed && wasRecording)
            drainFifoSamples (true);

        transferArmed.store (false, std::memory_order_release);
        transferRecording.store (false, std::memory_order_release);
        transferSeenPlay.store (false, std::memory_order_release);
        drainFifoSamples (false);

        sr = transferSampleRate.load (std::memory_order_relaxed);
        numCh = juce::jlimit (1, 2, transferChannels.load (std::memory_order_relaxed));
        total = juce::jmin (captureL.size(), captureR.size());
        durSec = sr > 0.0 ? static_cast<double> (total) / sr : 0.0;

        if (durSec > 0.1)
        {
            juce::WavAudioFormat wavFormat;
            auto memStream = std::make_unique<juce::MemoryOutputStream> (wav, false);
            std::unique_ptr<juce::AudioFormatWriter> writer (
                wavFormat.createWriterFor (memStream.release(), sr, static_cast<unsigned int> (numCh), 16, {}, 0));
            if (writer != nullptr)
            {
                constexpr size_t kChunk = 65536;
                juce::AudioBuffer<float> chunk (numCh, static_cast<int> (kChunk));
                size_t pos = 0;
                wrote = true;
                while (pos < total)
                {
                    const int count = static_cast<int> (juce::jmin (kChunk, total - pos));
                    juce::FloatVectorOperations::copy (chunk.getWritePointer (0), captureL.data() + pos, count);
                    if (numCh > 1)
                        juce::FloatVectorOperations::copy (chunk.getWritePointer (1), captureR.data() + pos, count);
                    if (! writer->writeFromAudioSampleBuffer (chunk, 0, count))
                    {
                        wrote = false;
                        break;
                    }
                    pos += static_cast<size_t> (count);
                }
            }
        }

        captureL.clear();
        captureL.shrink_to_fit();
        captureR.clear();
        captureR.shrink_to_fit();
        liveTransferDurSec.store (0.0, std::memory_order_relaxed);
    }

    if (wrote && ! wav.isEmpty())
    {
        const double startSec = transferStartSec.load (std::memory_order_relaxed);
        const auto newId = juce::Uuid().toString();
        const auto cacheDir = getCacheDirectory();
        const auto outFile = cacheDir.getChildFile (newId + ".wav");
        const bool savedToDisk = outFile.replaceWithData (wav.getData(), wav.getSize());

        juce::String oldId;
        {
            const juce::ScopedLock sl (transferWavLock);
            capturedWav = std::move (wav);
            capturedSampleRate = sr;
            capturedDurationSec = durSec;
            capturedStartSec = startSec;
        }
        {
            const juce::SpinLock::ScopedLockType lock (nonAraLock);
            oldId = transferCacheId;
            transferCacheId = savedToDisk ? newId : juce::String();
        }
        if (isSafeCacheId (oldId) && oldId != newId)
            cacheDir.getChildFile (oldId + ".wav").deleteFile();

        clearEditedAudio (nullptr);
        setActiveTimelineAlignment (startSec, true);
        transferHasData.store (true, std::memory_order_release);
        transferRevision.fetch_add (1, std::memory_order_release);
    }

    updateTimerRunning();
}

void MelodyneAudioProcessor::cancelTransfer()
{
    {
        const juce::ScopedLock dl (transferDrainLock);
        transferArmed.store (false, std::memory_order_release);
        transferRecording.store (false, std::memory_order_release);
        transferSeenPlay.store (false, std::memory_order_release);
        drainFifoSamples (false);
        captureL.clear();
        captureL.shrink_to_fit();
        captureR.clear();
        captureR.shrink_to_fit();
        liveTransferDurSec.store (0.0, std::memory_order_relaxed);
    }
    updateTimerRunning();
}

void MelodyneAudioProcessor::drainTransferFifo()
{
    bool shouldStop = false;
    {
        const juce::ScopedLock dl (transferDrainLock);
        const bool armed = transferArmed.load (std::memory_order_acquire);
        const bool rec = transferRecording.load (std::memory_order_acquire);
        drainFifoSamples (armed && rec);

        if (armed && rec)
        {
            const double dur = liveTransferDurSec.load (std::memory_order_relaxed);
            const bool stoppedAfterPlay = transferSeenPlay.load (std::memory_order_relaxed)
                                          && ! hostPlaying.load (std::memory_order_relaxed)
                                          && dur > 0.2;
            if (stoppedAfterPlay || dur >= kMaxDurationSec)
                shouldStop = true;
        }
    }
    if (shouldStop)
        stopTransfer();
}

TransferStateSnapshot MelodyneAudioProcessor::getTransferState() const noexcept
{
    return {
        transferArmed.load (std::memory_order_acquire),
        transferRecording.load (std::memory_order_acquire),
        liveTransferDurSec.load (std::memory_order_relaxed),
        transferRevision.load (std::memory_order_acquire),
        transferHasData.load (std::memory_order_acquire),
        transferStartSec.load (std::memory_order_relaxed)
    };
}

bool MelodyneAudioProcessor::copyTransferWav (juce::MemoryBlock& outWav,
                                              double& outSampleRate,
                                              double& outDurationSec,
                                              double& outStartSec) const
{
    const juce::ScopedLock sl (transferWavLock);
    if (capturedWav.isEmpty())
        return false;
    outWav = capturedWav;
    outSampleRate = capturedSampleRate;
    outDurationSec = capturedDurationSec;
    outStartSec = capturedStartSec;
    return true;
}

void MelodyneAudioProcessor::setActiveTimelineAlignment (double offsetSec, bool aligned) noexcept
{
    activeTimelineOffsetSec.store (offsetSec, std::memory_order_relaxed);
    activeAlignedToTimeline.store (aligned, std::memory_order_relaxed);
}

MelodyneARADocumentController* MelodyneAudioProcessor::getMelodyneARAController() const noexcept
{
#if JucePlugin_Enable_ARA
    if (auto* ext = getPlaybackRenderer())
        return juce::ARADocumentControllerSpecialisation::getSpecialisedDocumentController<MelodyneARADocumentController> (
            ext->getDocumentController());
    if (auto* ed = getEditorRenderer())
        return juce::ARADocumentControllerSpecialisation::getSpecialisedDocumentController<MelodyneARADocumentController> (
            ed->getDocumentController());
#endif
    return nullptr;
}

void MelodyneAudioProcessor::attachPendingRestoredToAra (MelodyneARADocumentController* explicitController)
{
#if JucePlugin_Enable_ARA
    auto* controller = explicitController != nullptr ? explicitController : getMelodyneARAController();
    if (controller == nullptr || getPlaybackRenderer() == nullptr)
        return;

    std::shared_ptr<const RenderedEditBuffer> pending;
    juce::String json;
    {
        const juce::SpinLock::ScopedLockType lock (nonAraLock);
        if (pendingRestoredAraBuffer == nullptr)
            return;
        pending = std::move (pendingRestoredAraBuffer);
        json = nonAraProjectJson;
    }

    const void* key = getTrackEditKey();
    controller->setEditedAudio (key, std::move (pending), json);
    controller->setBypass (key, standaloneBypass.load (std::memory_order_relaxed));
#else
    juce::ignoreUnused (explicitController);
#endif
}

void MelodyneAudioProcessor::setCommitError (const juce::String& err)
{
    const juce::SpinLock::ScopedLockType lock (nonAraLock);
    lastCommitError = err;
}

juce::String MelodyneAudioProcessor::getCommitError() const
{
    const juce::SpinLock::ScopedLockType lock (nonAraLock);
    return lastCommitError;
}

bool MelodyneAudioProcessor::hasEditedAudio (MelodyneARADocumentController* explicitController) const noexcept
{
#if JucePlugin_Enable_ARA
    auto* controller = explicitController != nullptr ? explicitController : getMelodyneARAController();
    if (controller != nullptr && controller->hasEditedAudio (getTrackEditKey()))
        return true;
#else
    juce::ignoreUnused (explicitController);
#endif
    const juce::SpinLock::ScopedLockType lock (nonAraLock);
    return nonAraEditedBuffer != nullptr && nonAraEditedBuffer->audio.getNumSamples() > 0;
}

int MelodyneAudioProcessor::getEditedNumSamples (MelodyneARADocumentController* explicitController) const noexcept
{
#if JucePlugin_Enable_ARA
    auto* controller = explicitController != nullptr ? explicitController : getMelodyneARAController();
    if (controller != nullptr)
    {
        if (auto buf = controller->getEditedAudio (getTrackEditKey()))
            return buf->audio.getNumSamples();
    }
#else
    juce::ignoreUnused (explicitController);
#endif
    const juce::SpinLock::ScopedLockType lock (nonAraLock);
    return nonAraEditedBuffer != nullptr ? nonAraEditedBuffer->audio.getNumSamples() : 0;
}

const char* MelodyneAudioProcessor::getCommitTargetMode (MelodyneARADocumentController* explicitController) const noexcept
{
#if JucePlugin_Enable_ARA
    auto* controller = explicitController != nullptr ? explicitController : getMelodyneARAController();
    if (controller != nullptr)
        return getPlaybackRenderer() != nullptr ? "ara" : "ara-deferred";
#else
    juce::ignoreUnused (explicitController);
#endif
    return "insert";
}

void MelodyneAudioProcessor::clearEditedAudio (MelodyneARADocumentController* explicitController)
{
#if JucePlugin_Enable_ARA
    auto* controller = explicitController != nullptr ? explicitController : getMelodyneARAController();
    if (controller != nullptr)
        controller->clearEditedAudio (getTrackEditKey());
#else
    juce::ignoreUnused (explicitController);
#endif
    const juce::SpinLock::ScopedLockType lock (nonAraLock);
    nonAraEditedBuffer.reset();
    pendingRestoredAraBuffer.reset();
    editedDiskDirty = true;
}

bool MelodyneAudioProcessor::applyRenderedWavBytes (const void* data,
                                                    size_t sizeInBytes,
                                                    const juce::String& projectJson,
                                                    MelodyneARADocumentController* explicitController,
                                                    bool isPatch,
                                                    double patchStartSec)
{
    if (data == nullptr || sizeInBytes < 44)
    {
        setCommitError ("empty_wav");
        return false;
    }

    juce::WavAudioFormat wavFormat;
    auto stream = std::make_unique<juce::MemoryInputStream> (data, sizeInBytes, false);
    std::unique_ptr<juce::AudioFormatReader> reader (wavFormat.createReaderFor (stream.release(), true));
    if (reader == nullptr || reader->lengthInSamples <= 0)
    {
        setCommitError ("invalid_wav");
        return false;
    }

    const double sr = reader->sampleRate > 0.0 ? reader->sampleRate : 48000.0;
    const int readerCh = juce::jlimit (1, 2, static_cast<int> (reader->numChannels));
    const juce::int64 maxSamples = static_cast<juce::int64> (sr * kMaxDurationSec);

    std::shared_ptr<RenderedEditBuffer> next;
    const void* trackKey = getTrackEditKey();
#if JucePlugin_Enable_ARA
    auto* controller = explicitController != nullptr ? explicitController : getMelodyneARAController();
#else
    juce::ignoreUnused (explicitController);
#endif

    if (isPatch)
    {
        std::shared_ptr<const RenderedEditBuffer> base;
#if JucePlugin_Enable_ARA
        if (controller != nullptr)
            base = controller->getEditedAudio (trackKey);
#endif
        if (base == nullptr)
        {
            const juce::SpinLock::ScopedLockType lock (nonAraLock);
            base = nonAraEditedBuffer;
        }

        if (base == nullptr || base->audio.getNumSamples() <= 0 || std::abs (base->sampleRate - sr) > 1.5)
        {
            setCommitError ("no_base");
            return false;
        }

        const int patchStart = juce::jmax (0, static_cast<int> (std::llround (patchStartSec * sr)));
        const int patchLen = static_cast<int> (juce::jmin<juce::int64> (reader->lengthInSamples, maxSamples));
        if (patchLen <= 0 || patchStart >= maxSamples)
        {
            setCommitError ("invalid_patch");
            return false;
        }

        const int copyLen = static_cast<int> (juce::jmin<juce::int64> (patchLen, maxSamples - patchStart));
        const int numCh = juce::jlimit (1, 2, juce::jmax (base->audio.getNumChannels(), readerCh));
        const int newLen = juce::jmax (base->audio.getNumSamples(), patchStart + copyLen);

        next = std::make_shared<RenderedEditBuffer>();
        next->sampleRate = base->sampleRate;
        next->timelineOffsetSec = base->timelineOffsetSec;
        next->alignedToTimeline = base->alignedToTimeline;
        next->audio.setSize (numCh, newLen, false, true, true);
        for (int ch = 0; ch < numCh; ++ch)
            next->audio.copyFrom (ch, 0, base->audio, ch % base->audio.getNumChannels(), 0, base->audio.getNumSamples());

        juce::AudioBuffer<float> patchBuf (readerCh, copyLen);
        reader->read (&patchBuf, 0, copyLen, 0, true, readerCh > 1);
        for (int ch = 0; ch < numCh; ++ch)
            next->audio.copyFrom (ch, patchStart, patchBuf, ch % readerCh, 0, copyLen);
    }
    else
    {
        const int numSamples = static_cast<int> (juce::jmin<juce::int64> (reader->lengthInSamples, maxSamples));
        if (numSamples <= 0)
        {
            setCommitError ("empty_samples");
            return false;
        }

        next = std::make_shared<RenderedEditBuffer>();
        next->sampleRate = sr;
        next->timelineOffsetSec = activeTimelineOffsetSec.load (std::memory_order_relaxed);
        next->alignedToTimeline = activeAlignedToTimeline.load (std::memory_order_relaxed);
        next->audio.setSize (readerCh, numSamples, false, true, true);
        reader->read (&next->audio, 0, numSamples, 0, true, readerCh > 1);
    }

    juce::String effectiveJson = projectJson;
    if (effectiveJson.isEmpty())
    {
        const juce::SpinLock::ScopedLockType lock (nonAraLock);
        effectiveJson = nonAraProjectJson;
    }

    bool deferredAraAttach = false;
#if JucePlugin_Enable_ARA
    if (controller != nullptr)
    {
        controller->setEditedAudio (trackKey, next, effectiveJson);
        deferredAraAttach = (getPlaybackRenderer() == nullptr);
    }
#else
    juce::ignoreUnused (trackKey);
#endif

    {
        const juce::SpinLock::ScopedLockType lock (nonAraLock);
        if (deferredAraAttach)
            pendingRestoredAraBuffer = next;
        else
            pendingRestoredAraBuffer.reset();
        nonAraEditedBuffer = std::move (next);
        nonAraProjectJson = effectiveJson;
        editedDiskDirty = true;
        lastCommitError.clear();
    }

    if (deferredAraAttach)
        updateTimerRunning();

    if (auto* mm = juce::MessageManager::getInstanceWithoutCreating(); mm != nullptr && mm->isThisTheMessageThread())
        updateHostDisplay (ChangeDetails().withNonParameterStateChanged (true));

    return true;
}

bool MelodyneAudioProcessor::applyRenderedWavBase64 (const juce::String& wavBase64,
                                                     const juce::String& projectJson,
                                                     MelodyneARADocumentController* explicitController)
{
    juce::MemoryBlock decoded;
    if (! appendStandardBase64 (wavBase64, decoded, false) || decoded.isEmpty())
    {
        setCommitError ("base64_decode");
        return false;
    }
    return applyRenderedWavBytes (decoded.getData(), decoded.getSize(), projectJson, explicitController, false, 0.0);
}

void MelodyneAudioProcessor::beginCommit (bool isPatch, double patchStartSec)
{
    const juce::ScopedLock sl (commitLock);
    pendingCommitWavBytes.reset();
    pendingCommitJson.clear();
    pendingCommitIsPatch = isPatch;
    pendingCommitPatchStartSec = juce::jmax (0.0, patchStartSec);
    pendingCommitFailed = false;
    setCommitError ({});
}

void MelodyneAudioProcessor::appendCommitChunk (const juce::String& wavBase64Part,
                                                const juce::String& jsonPart,
                                                bool urlSafe)
{
    const juce::ScopedLock sl (commitLock);
    if (pendingCommitFailed)
        return;

    if (wavBase64Part.isNotEmpty())
    {
        if (! appendStandardBase64 (wavBase64Part, pendingCommitWavBytes, urlSafe))
        {
            pendingCommitFailed = true;
            setCommitError ("base64_chunk");
            return;
        }
    }
    if (jsonPart.isNotEmpty())
        pendingCommitJson.append (jsonPart.toRawUTF8(), jsonPart.getNumBytesAsUTF8());
}

void MelodyneAudioProcessor::appendCommitJsonBase64Url (const juce::String& jsonBase64UrlPart)
{
    const juce::ScopedLock sl (commitLock);
    if (pendingCommitFailed || jsonBase64UrlPart.isEmpty())
        return;
    juce::MemoryBlock decoded;
    if (! appendStandardBase64 (jsonBase64UrlPart, decoded, true))
    {
        pendingCommitFailed = true;
        setCommitError ("json_base64");
        return;
    }
    if (! decoded.isEmpty())
        pendingCommitJson.append (static_cast<const char*> (decoded.getData()), decoded.getSize());
}

bool MelodyneAudioProcessor::finishCommit (MelodyneARADocumentController* explicitController)
{
    const juce::ScopedLock sl (commitLock);
    bool ok = false;
    if (! pendingCommitFailed)
    {
        const auto jsonStr = pendingCommitJson.empty()
                                 ? juce::String()
                                 : juce::String::fromUTF8 (pendingCommitJson.data(),
                                                           static_cast<int> (pendingCommitJson.size()));
        ok = applyRenderedWavBytes (pendingCommitWavBytes.getData(),
                                    pendingCommitWavBytes.getSize(),
                                    jsonStr,
                                    explicitController,
                                    pendingCommitIsPatch,
                                    pendingCommitPatchStartSec);
    }

    pendingCommitWavBytes.reset();
    pendingCommitJson.clear();
    pendingCommitJson.shrink_to_fit();
    pendingCommitIsPatch = false;
    pendingCommitPatchStartSec = 0.0;
    pendingCommitFailed = false;

    commitOk.store (ok, std::memory_order_release);
    commitSeq.fetch_add (1, std::memory_order_release);
    return ok;
}

void MelodyneAudioProcessor::setBypass (bool shouldBypass, MelodyneARADocumentController* explicitController)
{
    standaloneBypass.store (shouldBypass, std::memory_order_relaxed);
#if JucePlugin_Enable_ARA
    auto* controller = explicitController != nullptr ? explicitController : getMelodyneARAController();
    if (controller != nullptr)
        controller->setBypass (getTrackEditKey(), shouldBypass);
#else
    juce::ignoreUnused (explicitController);
#endif
}

bool MelodyneAudioProcessor::isBypassed() const noexcept
{
#if JucePlugin_Enable_ARA
    if (auto* controller = getMelodyneARAController())
        return controller->isBypassed (getTrackEditKey());
#endif
    return standaloneBypass.load (std::memory_order_relaxed);
}

HostTransportSnapshot MelodyneAudioProcessor::getTransportSnapshot() const noexcept
{
    return {
        hostPlaying.load (std::memory_order_relaxed),
        hostTimeSec.load (std::memory_order_relaxed),
        hostBpm.load (std::memory_order_relaxed),
        hostTimeSigNum.load (std::memory_order_relaxed),
        hostTimeSigDen.load (std::memory_order_relaxed),
        hostHasTempo.load (std::memory_order_relaxed),
        hostHasTimeSig.load (std::memory_order_relaxed)
    };
}

juce::String MelodyneAudioProcessor::getSavedProjectJson (MelodyneARADocumentController* explicitController) const
{
    {
        const juce::SpinLock::ScopedLockType lock (nonAraLock);
        if (nonAraProjectJson.isNotEmpty())
            return nonAraProjectJson;
    }
#if JucePlugin_Enable_ARA
    auto* controller = explicitController != nullptr ? explicitController : getMelodyneARAController();
    if (controller != nullptr)
        return controller->getSavedProjectJson();
#else
    juce::ignoreUnused (explicitController);
#endif
    return {};
}

void MelodyneAudioProcessor::persistEditedBufferToDiskIfDirty()
{
    std::shared_ptr<const RenderedEditBuffer> bufCopy;
    juce::String oldEditId;
    {
        const juce::SpinLock::ScopedLockType lock (nonAraLock);
        if (! editedDiskDirty)
            return;
        editedDiskDirty = false;
        bufCopy = nonAraEditedBuffer;
        oldEditId = editedCacheId;
    }

    const auto cacheDir = getCacheDirectory();
    if (bufCopy == nullptr || bufCopy->audio.getNumSamples() <= 0)
    {
        if (isSafeCacheId (oldEditId))
            cacheDir.getChildFile (oldEditId + "-edit.wav").deleteFile();
        const juce::SpinLock::ScopedLockType lock (nonAraLock);
        editedCacheId.clear();
        return;
    }

    juce::MemoryBlock wav;
    if (! encodeBufferToWav16 (bufCopy->audio, bufCopy->sampleRate, wav) || wav.isEmpty())
        return;

    const auto newId = juce::Uuid().toString();
    if (cacheDir.getChildFile (newId + "-edit.wav").replaceWithData (wav.getData(), wav.getSize()))
    {
        if (isSafeCacheId (oldEditId) && oldEditId != newId)
            cacheDir.getChildFile (oldEditId + "-edit.wav").deleteFile();
        const juce::SpinLock::ScopedLockType lock (nonAraLock);
        editedCacheId = newId;
    }
}

void MelodyneAudioProcessor::getStateInformation (juce::MemoryBlock& destData)
{
    persistEditedBufferToDiskIfDirty();

    juce::String projJson, tId, eId;
    double tStart = 0.0;
    {
        const juce::SpinLock::ScopedLockType lock (nonAraLock);
        projJson = nonAraProjectJson;
        tId = transferCacheId;
        eId = editedCacheId;
    }
    if (projJson.isEmpty())
        projJson = getSavedProjectJson (nullptr);
    {
        const juce::ScopedLock sl (transferWavLock);
        tStart = capturedStartSec;
    }

    juce::DynamicObject::Ptr root = new juce::DynamicObject();
    root->setProperty ("v", 2);
    root->setProperty ("projectJson", projJson);
    root->setProperty ("transferCacheId", tId);
    root->setProperty ("transferStartSec", tStart);
    root->setProperty ("editedCacheId", eId);
    root->setProperty ("activeOffsetSec", activeTimelineOffsetSec.load (std::memory_order_relaxed));
    root->setProperty ("activeAligned", activeAlignedToTimeline.load (std::memory_order_relaxed));
    root->setProperty ("bypassed", isBypassed());

    const auto payload = juce::JSON::toString (juce::var (root.get()), true);
    juce::MemoryOutputStream out (destData, true);
    out.writeString (payload);
}

void MelodyneAudioProcessor::setStateInformation (const void* data, int sizeInBytes)
{
    if (data == nullptr || sizeInBytes <= 0)
        return;

    juce::MemoryInputStream in (data, static_cast<size_t> (sizeInBytes), false);
    const auto rawText = in.readString();
    if (rawText.isEmpty())
        return;

    juce::String projJson;
    juce::String tId, eId;
    double tStart = 0.0;
    double offsetSec = 0.0;
    bool aligned = true;
    bool bypassState = false;

    const auto parsed = juce::JSON::parse (rawText);
    if (auto* obj = parsed.getDynamicObject(); obj != nullptr && static_cast<int> (obj->getProperty ("v")) == 2)
    {
        projJson = obj->getProperty ("projectJson").toString();
        tId = obj->getProperty ("transferCacheId").toString();
        eId = obj->getProperty ("editedCacheId").toString();
        tStart = static_cast<double> (obj->getProperty ("transferStartSec"));
        offsetSec = static_cast<double> (obj->getProperty ("activeOffsetSec"));
        aligned = static_cast<bool> (obj->getProperty ("activeAligned"));
        bypassState = static_cast<bool> (obj->getProperty ("bypassed"));
    }
    else
    {
        projJson = rawText;
    }

    setActiveTimelineAlignment (offsetSec, aligned);
    standaloneBypass.store (bypassState, std::memory_order_relaxed);

    const auto cacheDir = getCacheDirectory();

    // Restore cached Transfer WAV if present on disk
    if (isSafeCacheId (tId))
    {
        const auto wavFile = cacheDir.getChildFile (tId + ".wav");
        juce::MemoryBlock wav;
        if (wavFile.existsAsFile() && wavFile.loadFileAsData (wav) && wav.getSize() >= 44)
        {
            juce::WavAudioFormat wavFormat;
            auto s = std::make_unique<juce::MemoryInputStream> (wav.getData(), wav.getSize(), false);
            std::unique_ptr<juce::AudioFormatReader> reader (wavFormat.createReaderFor (s.release(), true));
            if (reader != nullptr && reader->lengthInSamples > 0 && reader->sampleRate > 0.0)
            {
                const juce::ScopedLock sl (transferWavLock);
                capturedWav = std::move (wav);
                capturedSampleRate = reader->sampleRate;
                capturedDurationSec = static_cast<double> (reader->lengthInSamples) / reader->sampleRate;
                capturedStartSec = tStart;
                transferHasData.store (true, std::memory_order_release);
                transferRevision.fetch_add (1, std::memory_order_release);
            }
        }
    }

    // Restore cached edited WAV so playback in REAPER works immediately even before opening the UI
    std::shared_ptr<RenderedEditBuffer> restoredEdit;
    if (isSafeCacheId (eId))
    {
        const auto editFile = cacheDir.getChildFile (eId + "-edit.wav");
        juce::MemoryBlock wav;
        if (editFile.existsAsFile() && editFile.loadFileAsData (wav) && wav.getSize() >= 44)
        {
            juce::WavAudioFormat wavFormat;
            auto s = std::make_unique<juce::MemoryInputStream> (wav.getData(), wav.getSize(), false);
            std::unique_ptr<juce::AudioFormatReader> reader (wavFormat.createReaderFor (s.release(), true));
            if (reader != nullptr && reader->lengthInSamples > 0 && reader->sampleRate > 0.0)
            {
                restoredEdit = std::make_shared<RenderedEditBuffer>();
                restoredEdit->sampleRate = reader->sampleRate;
                restoredEdit->timelineOffsetSec = offsetSec;
                restoredEdit->alignedToTimeline = aligned;
                const int numCh = juce::jlimit (1, 2, static_cast<int> (reader->numChannels));
                const int numSamples = static_cast<int> (juce::jmin<juce::int64> (
                    reader->lengthInSamples, static_cast<juce::int64> (reader->sampleRate * kMaxDurationSec)));
                restoredEdit->audio.setSize (numCh, numSamples, false, true, true);
                reader->read (&restoredEdit->audio, 0, numSamples, 0, true, numCh > 1);
            }
        }
    }

    {
        const juce::SpinLock::ScopedLockType lock (nonAraLock);
        nonAraProjectJson = projJson;
        transferCacheId = isSafeCacheId (tId) ? tId : juce::String();
        editedCacheId = isSafeCacheId (eId) ? eId : juce::String();
        editedDiskDirty = false;
        if (restoredEdit != nullptr)
        {
            nonAraEditedBuffer = restoredEdit;
            pendingRestoredAraBuffer = restoredEdit;
        }
    }

    attachPendingRestoredToAra (nullptr);
    updateTimerRunning();
}

juce::AudioProcessorEditor* MelodyneAudioProcessor::createEditor()
{
    return new MelodyneAudioProcessorEditor (*this);
}

juce::AudioProcessor* JUCE_CALLTYPE createPluginFilter()
{
    return new MelodyneAudioProcessor();
}
