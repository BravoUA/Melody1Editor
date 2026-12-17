#include "PluginProcessor.h"
#include "PluginEditor.h"

MelodyneAudioProcessor::MelodyneAudioProcessor()
    : AudioProcessor (BusesProperties()
                          .withInput ("Input", juce::AudioChannelSet::stereo(), true)
                          .withOutput ("Output", juce::AudioChannelSet::stereo(), true))
{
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
        return;

    // Non-ARA VST3 fallback: play committed edited buffer aligned to DAW playhead, or pass through
    if (isBypassed() || ! hostPlaying.load (std::memory_order_relaxed))
        return;

    std::shared_ptr<const RenderedEditBuffer> edited;
    {
        const juce::SpinLock::ScopedTryLockType lock (nonAraLock);
        if (lock.isLocked())
            edited = nonAraEditedBuffer;
    }

    if (edited == nullptr || edited->audio.getNumSamples() <= 0)
        return;

    const auto numSamples = buffer.getNumSamples();
    const auto numChannels = buffer.getNumChannels();
    const double startSec = hostTimeSec.load (std::memory_order_relaxed);
    const double ratio = edited->sampleRate / currentSampleRate;
    const auto srcChCount = edited->audio.getNumChannels();
    const auto srcLen = edited->audio.getNumSamples();

    for (int i = 0; i < numSamples; ++i)
    {
        const double srcPos = startSec * edited->sampleRate + static_cast<double> (i) * ratio;
        const int idx0 = static_cast<int> (srcPos);
        if (idx0 < 0 || idx0 >= srcLen)
            continue;
        const int idx1 = juce::jmin (srcLen - 1, idx0 + 1);
        const float frac = static_cast<float> (srcPos - static_cast<double> (idx0));
        for (int ch = 0; ch < numChannels; ++ch)
        {
            const auto* src = edited->audio.getReadPointer (ch % srcChCount);
            buffer.setSample (ch, i, src[idx0] + (src[idx1] - src[idx0]) * frac);
        }
    }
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

bool MelodyneAudioProcessor::applyRenderedWavBase64 (const juce::String& wavBase64, const juce::String& projectJson)
{
    juce::MemoryBlock decoded;
    if (! decoded.fromBase64Encoding (wavBase64) || decoded.isEmpty())
        return false;

    juce::WavAudioFormat wavFormat;
    auto stream = std::make_unique<juce::MemoryInputStream> (decoded.getData(), decoded.getSize(), false);
    std::unique_ptr<juce::AudioFormatReader> reader (wavFormat.createReaderFor (stream.release(), true));
    if (reader == nullptr || reader->lengthInSamples <= 0)
        return false;

    auto next = std::make_shared<RenderedEditBuffer>();
    next->sampleRate = reader->sampleRate > 0.0 ? reader->sampleRate : 48000.0;
    const int numCh = juce::jlimit (1, 2, static_cast<int> (reader->numChannels));
    const int numSamples = static_cast<int> (juce::jmin<juce::int64> (reader->lengthInSamples, 48000 * 120));
    next->audio.setSize (numCh, numSamples, false, true, true);
    reader->read (&next->audio, 0, numSamples, 0, true, numCh > 1);

    if (auto* controller = getMelodyneARAController())
    {
        controller->setEditedAudio (next, projectJson);
    }

    {
        const juce::SpinLock::ScopedLockType lock (nonAraLock);
        nonAraEditedBuffer = std::move (next);
        nonAraProjectJson = projectJson;
    }

    return true;
}

void MelodyneAudioProcessor::setBypass (bool shouldBypass)
{
    standaloneBypass.store (shouldBypass, std::memory_order_relaxed);
    if (auto* controller = getMelodyneARAController())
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

juce::String MelodyneAudioProcessor::getSavedProjectJson() const
{
    if (auto* controller = getMelodyneARAController())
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
