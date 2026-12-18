#pragma once

#include <JuceHeader.h>
#include "PluginProcessor.h"

class MelodyneAudioProcessorEditor : public juce::AudioProcessorEditor,
                                     public juce::AudioProcessorEditorARAExtension,
                                     private juce::Timer
{
public:
    explicit MelodyneAudioProcessorEditor (MelodyneAudioProcessor& processor);
    ~MelodyneAudioProcessorEditor() override;

    void resized() override;
    void paint (juce::Graphics& g) override;

private:
    void timerCallback() override;
    MelodyneARADocumentController* resolveARAController() const noexcept;
    std::optional<juce::WebBrowserComponent::Resource> provideResource (const juce::String& urlPath);

    MelodyneAudioProcessor& audioProcessor;
    std::unique_ptr<juce::MemoryInputStream> zipStream;
    std::unique_ptr<juce::ZipFile> webUiZip;
    std::unique_ptr<juce::WebBrowserComponent> webView;

    // Cached ARA WAV bytes so repeated UI fetches don't re-read from the DAW
    uint64_t cachedAraSignature = 0;
    juce::MemoryBlock cachedAraWav;
    double cachedAraOffsetSec = 0.0;
    bool cachedAraAlignedToTimeline = true;
    uint64_t manualRefreshNonce = 0;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (MelodyneAudioProcessorEditor)
};
