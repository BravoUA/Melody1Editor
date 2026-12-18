#include "PluginProcessor.h"
#include "PluginEditor.h"
#include <cmath>

MelodyneAudioProcessor::MelodyneAudioProcessor()
    : AudioProcessor (BusesProperties()
                          .withInput ("Input", juce::AudioChannelSet::stereo(), true)
                          .withOutput ("Output", juce::AudioChannelSet::stereo(), true))
{
    transferRing.clear();
}

void MelodyneAudioProcessor::prepareToPlay (double sampleRate, int samplesPerBlock)
{
    currentSampleRate = sampleRate > 0.0 ? sampleRate : 48000.0;
    prepareToPlayForARA (sampleRate, samplesPerBlock, getMainBusNumOutputChannels(), getProcessingPrecision());
}

void MelodyneAudioProcessor::releaseResources()
{
    releaseResourcesForARA();
}

bool MelodyneAudioProcessor::isBusesLayoutSupported (const BusesLayout& layouts) const
{
    const auto out = layouts.getMainOutputChannelSet();
    if (out != juce::AudioChannelSet::mono() && out != juce::AudioChannelSet::stereo())
        return false;
    return layouts.getMainInputChannelSet() == out;
}

double MelodyneAudioProcessor::getTailLengthSeconds() const
{
    double tail = 0.0;
    if (getTailLengthSecondsForARA (tail))
        return tail;
    return 0.0;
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
        {
            shouldCapture = true;
        }
        else if (! transferRecording.load (std::memory_order_relaxed))
        {
            if (buffer.getMagnitude (0, n) > 0.001f)
                shouldCapture = true;
        }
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
                hostBpm.store (*bpm, std::memory_order_relaxed);
        }
    }

    // When bound via ARA2 in REAPER, delegate playback to MelodyneARAPlaybackRenderer
    const auto realtime = isNonRealtime() ? juce::AudioProcessor::Realtime::no
                                          : juce::AudioProcessor::Realtime::yes;
    if (processBlockForARA (buffer, realtime, getPlayHead()))
    {
        captureTransferIfArmed (buffer);
        return;
    }

    // While Transfer is armed on a regular VST3 insert, capture dry input and pass it through untouched
    if (captureTransferIfArmed (buffer))
        return;

    // Non-ARA VST3 playback: play committed edited buffer aligned to its capture/timeline position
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

void MelodyneAudioProcessor::stopTransfer()
{
    const bool wasArmed = transferArmed.load (std::memory_order_acquire);
    const bool wasRecording = transferRecording.load (std::memory_order_acquire);
    if (wasArmed && wasRecording)
        drainFifoSamples (true);

    transferArmed.store (false, std::memory_order_release);
    transferRecording.store (false, std::memory_order_release);
    transferSeenPlay.store (false, std::memory_order_release);
    drainFifoSamples (false);

    const double sr = transferSampleRate.load (std::memory_order_relaxed);
    const int numCh = juce::jlimit (1, 2, transferChannels.load (std::memory_order_relaxed));
    const size_t total = juce::jmin (captureL.size(), captureR.size());
    const double durSec = sr > 0.0 ? static_cast<double> (total) / sr : 0.0;

    if (durSec > 0.15)
    {
        juce::MemoryBlock wav;
        bool wrote = false;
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

        if (wrote && ! wav.isEmpty())
        {
            const double startSec = transferStartSec.load (std::memory_order_relaxed);
            {
                const juce::ScopedLock sl (transferWavLock);
                capturedWav = std::move (wav);
                capturedSampleRate = sr;
                capturedDurationSec = durSec;
                capturedStartSec = startSec;
            }
            setActiveTimelineAlignment (startSec, true);
            transferHasData.store (true, std::memory_order_release);
            transferRevision.fetch_add (1, std::memory_order_release);
        }
    }

    captureL.clear();
    captureL.shrink_to_fit();
    captureR.clear();
    captureR.shrink_to_fit();
    liveTransferDurSec.store (0.0, std::memory_order_relaxed);
}

void MelodyneAudioProcessor::cancelTransfer()
{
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

void MelodyneAudioProcessor::drainTransferFifo()
{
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
            stopTransfer();
    }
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
    if (auto* ext = getPlaybackRenderer())
        return juce::ARADocumentControllerSpecialisation::getSpecialisedDocumentController<MelodyneARADocumentController> (
            ext->getDocumentController());
    if (auto* ed = getEditorRenderer())
        return juce::ARADocumentControllerSpecialisation::getSpecialisedDocumentController<MelodyneARADocumentController> (
            ed->getDocumentController());
    return nullptr;
}

bool MelodyneAudioProcessor::applyRenderedWavBytes (const void* data,
                                                    size_t sizeInBytes,
                                                    const juce::String& projectJson,
                                                    MelodyneARADocumentController* explicitController)
{
    if (data == nullptr || sizeInBytes == 0)
        return false;

    juce::WavAudioFormat wavFormat;
    auto stream = std::make_unique<juce::MemoryInputStream> (data, sizeInBytes, false);
    std::unique_ptr<juce::AudioFormatReader> reader (wavFormat.createReaderFor (stream.release(), true));
    if (reader == nullptr || reader->lengthInSamples <= 0)
        return false;

    auto next = std::make_shared<RenderedEditBuffer>();
    next->sampleRate = reader->sampleRate > 0.0 ? reader->sampleRate : 48000.0;
    next->timelineOffsetSec = activeTimelineOffsetSec.load (std::memory_order_relaxed);
    next->alignedToTimeline = activeAlignedToTimeline.load (std::memory_order_relaxed);

    const int numCh = juce::jlimit (1, 2, static_cast<int> (reader->numChannels));
    const juce::int64 maxSamples = static_cast<juce::int64> (next->sampleRate * kMaxDurationSec);
    const int numSamples = static_cast<int> (juce::jmin<juce::int64> (reader->lengthInSamples, maxSamples));
    if (numSamples <= 0)
        return false;

    next->audio.setSize (numCh, numSamples, false, true, true);
    reader->read (&next->audio, 0, numSamples, 0, true, numCh > 1);

    auto* controller = explicitController != nullptr ? explicitController : getMelodyneARAController();
    if (controller != nullptr)
        controller->setEditedAudio (next, projectJson);

    {
        const juce::SpinLock::ScopedLockType lock (nonAraLock);
        nonAraEditedBuffer = std::move (next);
        nonAraProjectJson = projectJson;
    }

    return true;
}

bool MelodyneAudioProcessor::applyRenderedWavBase64 (const juce::String& wavBase64,
                                                     const juce::String& projectJson,
                                                     MelodyneARADocumentController* explicitController)
{
    juce::MemoryBlock decoded;
    if (! decoded.fromBase64Encoding (wavBase64) || decoded.isEmpty())
        return false;
    return applyRenderedWavBytes (decoded.getData(), decoded.getSize(), projectJson, explicitController);
}

void MelodyneAudioProcessor::beginCommit()
{
    pendingCommitWavBytes.reset();
    pendingCommitJson.clear();
}

void MelodyneAudioProcessor::appendCommitChunk (const juce::String& wavBase64Part, const juce::String& jsonPart)
{
    if (wavBase64Part.isNotEmpty())
    {
        juce::MemoryBlock decoded;
        if (decoded.fromBase64Encoding (wavBase64Part) && ! decoded.isEmpty())
            pendingCommitWavBytes.append (decoded.getData(), decoded.getSize());
    }
    if (jsonPart.isNotEmpty())
        pendingCommitJson.append (jsonPart.toRawUTF8(), jsonPart.getNumBytesAsUTF8());
}

bool MelodyneAudioProcessor::finishCommit (MelodyneARADocumentController* explicitController)
{
    const auto jsonStr = juce::String::fromUTF8 (pendingCommitJson.data(), static_cast<int> (pendingCommitJson.size()));
    const bool ok = applyRenderedWavBytes (pendingCommitWavBytes.getData(),
                                           pendingCommitWavBytes.getSize(),
                                           jsonStr,
                                           explicitController);
    pendingCommitWavBytes.reset();
    pendingCommitJson.clear();
    pendingCommitJson.shrink_to_fit();

    commitOk.store (ok, std::memory_order_release);
    commitSeq.fetch_add (1, std::memory_order_release);
    return ok;
}

void MelodyneAudioProcessor::setBypass (bool shouldBypass, MelodyneARADocumentController* explicitController)
{
    standaloneBypass.store (shouldBypass, std::memory_order_relaxed);
    auto* controller = explicitController != nullptr ? explicitController : getMelodyneARAController();
    if (controller != nullptr)
        controller->setBypass (shouldBypass);
}

bool MelodyneAudioProcessor::isBypassed() const noexcept
{
    if (auto* controller = getMelodyneARAController())
        return controller->isBypassed();
    return standaloneBypass.load (std::memory_order_relaxed);
}

HostTransportSnapshot MelodyneAudioProcessor::getTransportSnapshot() const noexcept
{
    return {
        hostPlaying.load (std::memory_order_relaxed),
        hostTimeSec.load (std::memory_order_relaxed),
        hostBpm.load (std::memory_order_relaxed)
    };
}

juce::String MelodyneAudioProcessor::getSavedProjectJson (MelodyneARADocumentController* explicitController) const
{
    auto* controller = explicitController != nullptr ? explicitController : getMelodyneARAController();
    if (controller != nullptr)
    {
        auto araJson = controller->getSavedProjectJson();
        if (araJson.isNotEmpty())
            return araJson;
    }
    const juce::SpinLock::ScopedLockType lock (nonAraLock);
    return nonAraProjectJson;
}

void MelodyneAudioProcessor::getStateInformation (juce::MemoryBlock& destData)
{
    const auto json = getSavedProjectJson();
    juce::MemoryOutputStream out (destData, true);
    out.writeString (json);
}

void MelodyneAudioProcessor::setStateInformation (const void* data, int sizeInBytes)
{
    if (data == nullptr || sizeInBytes <= 0)
        return;
    juce::MemoryInputStream in (data, static_cast<size_t> (sizeInBytes), false);
    const auto json = in.readString();
    if (json.isNotEmpty())
    {
        const juce::SpinLock::ScopedLockType lock (nonAraLock);
        nonAraProjectJson = json;
    }
}

juce::AudioProcessorEditor* MelodyneAudioProcessor::createEditor()
{
    return new MelodyneAudioProcessorEditor (*this);
}

juce::AudioProcessor* JUCE_CALLTYPE createPluginFilter()
{
    return new MelodyneAudioProcessor();
}
