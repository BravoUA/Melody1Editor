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
    void pushHostStateToUI();
    std::optional<juce::WebBrowserComponent::Resource> provideResource (const juce::String& urlPath);

    MelodyneAudioProcessor& audioProcessor;
    std::unique_ptr<juce::MemoryInputStream> zipStream;
    std::unique_ptr<juce::ZipFile> webUiZip;
    std::unique_ptr<juce::WebBrowserComponent> webView;

    bool uiReady = false;
    uint64_t lastPushedRevision = 0;
    bool lastPlaying = false;
    double lastTimeSec = -1.0;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (MelodyneAudioProcessorEditor)
};
