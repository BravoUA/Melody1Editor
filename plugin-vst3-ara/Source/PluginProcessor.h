#pragma once

#include <JuceHeader.h>
#include "ARADocumentController.h"

struct HostTransportSnapshot
{
    bool playing = false;
    double timeSec = 0.0;
    double bpm = 120.0;
};

class MelodyneAudioProcessor : public juce::AudioProcessor,
                               public juce::AudioProcessorARAExtension
{
public:
    MelodyneAudioProcessor();
    ~MelodyneAudioProcessor() override = default;

    void prepareToPlay (double sampleRate, int samplesPerBlock) override;
    void releaseResources() override;
    bool isBusesLayoutSupported (const BusesLayout& layouts) const override;
    void processBlock (juce::AudioBuffer<float>&, juce::MidiBuffer&) override;

    juce::AudioProcessorEditor* createEditor() override;
    bool hasEditor() const override { return true; }

    const juce::String getName() const override { return JucePlugin_Name; }
    bool acceptsMidi() const override { return false; }
    bool producesMidi() const override { return false; }
    bool isMidiEffect() const override { return false; }
    double getTailLengthSeconds() const override;

    int getNumPrograms() override { return 1; }
    int getCurrentProgram() override { return 0; }
    void setCurrentProgram (int) override {}
    const juce::String getProgramName (int) override { return {}; }
    void changeProgramName (int, const juce::String&) override {}

    void getStateInformation (juce::MemoryBlock& destData) override;
    void setStateInformation (const void* data, int sizeInBytes) override;

    /** Called by the WebView editor when the user commits edits. */
    bool applyRenderedWavBase64 (const juce::String& wavBase64, const juce::String& projectJson);
    void setBypass (bool shouldBypass);
    bool isBypassed() const noexcept;

    HostTransportSnapshot getTransportSnapshot() const noexcept;
    juce::String getSavedProjectJson() const;

    MelodyneARADocumentController* getMelodyneARAController() const noexcept;

private:
    std::atomic<bool> hostPlaying { false };
    std::atomic<double> hostTimeSec { 0.0 };
    std::atomic<double> hostBpm { 120.0 };
    std::atomic<bool> standaloneBypass { false };
    double currentSampleRate = 48000.0;

    mutable juce::SpinLock nonAraLock;
    std::shared_ptr<const RenderedEditBuffer> nonAraEditedBuffer;
    juce::String nonAraProjectJson;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (MelodyneAudioProcessor)
};
