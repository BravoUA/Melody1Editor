#pragma once

#include <JuceHeader.h>
#include <atomic>
#include <map>
#include <memory>
#include <string>
#include <type_traits>

/**
 * Immutable stereo audio buffer rendered from the Melodyne DNA editor UI.
 * Swapped atomically so the real-time ARA playback thread never locks or allocates.
 */
struct RenderedEditBuffer
{
    juce::AudioBuffer<float> audio;
    double sampleRate = 48000.0;
};

class MelodyneARADocumentController;

/**
 * Plays back ARA2 playback regions in REAPER.
 * Outputs the edited buffer when the user has committed edits (unless bypassed),
 * otherwise streams the original host audio transparently via ARAAudioSourceReader.
 */
class MelodyneARAPlaybackRenderer : public juce::ARAPlaybackRenderer
{
public:
    using juce::ARAPlaybackRenderer::ARAPlaybackRenderer;

    void prepareToPlay (double sampleRate,
                        int maximumSamplesPerBlock,
                        int numChannels,
                        juce::AudioProcessor::ProcessingPrecision precision,
                        AlwaysNonRealtime alwaysNonRealtime = AlwaysNonRealtime::no) override;

    void releaseResources() override;

    bool processBlock (juce::AudioBuffer<float>& buffer,
                       juce::AudioProcessor::Realtime realtime,
                       const juce::AudioPlayHead::PositionInfo& positionInfo) noexcept override;

private:
    MelodyneARADocumentController* getMelodyneController() const noexcept;

    double currentSampleRate = 48000.0;
    int maxBlockSize = 512;
    juce::AudioBuffer<float> tempReadBuffer;
    std::map<juce::ARAAudioSource*, std::unique_ptr<juce::ARAAudioSourceReader>> sourceReaders;
};

/**
 * Owns the shared ARA2 document state for a REAPER project:
 * - caches edited PCM audio returned by the WebView editor
 * - persists/restores the Melodyne project JSON inside the DAW's .rpp archive
 * - signals the editor UI when a host audio source becomes available
 */
class MelodyneARADocumentController : public juce::ARADocumentControllerSpecialisation
{
public:
    using juce::ARADocumentControllerSpecialisation::ARADocumentControllerSpecialisation;

    void setEditedAudio (std::shared_ptr<const RenderedEditBuffer> nextBuffer,
                         const juce::String& projectJson);

    std::shared_ptr<const RenderedEditBuffer> getEditedAudio() const noexcept;

    void setBypass (bool shouldBypass) noexcept { bypassed.store (shouldBypass, std::memory_order_relaxed); }
    bool isBypassed() const noexcept { return bypassed.load (std::memory_order_relaxed); }

    juce::String getSavedProjectJson() const;

    /** Increments whenever REAPER updates an audio source's sample access. */
    uint64_t getSourceRevision() const noexcept { return sourceRevision.load (std::memory_order_acquire); }

    /** Reads the primary ARA audio source into a WAV base64 payload (capped at 45s). */
    bool readPrimarySourceAsWavBase64 (juce::String& outName,
                                       double& outSampleRate,
                                       double& outDurationSec,
                                       juce::String& outWavBase64);

protected:
    juce::ARAPlaybackRenderer* doCreatePlaybackRenderer() override;

    void didUpdateAudioSourceProperties (juce::ARAAudioSource* audioSource) noexcept override;
    void didEnableAudioSourceSamplesAccess (juce::ARAAudioSource* audioSource, bool isEnabled) noexcept override;

    bool doRestoreObjectsFromStream (juce::ARAInputStream& input,
                                     const juce::ARARestoreObjectsFilter* filter) override;
    bool doStoreObjectsToStream (juce::ARAOutputStream& output,
                                 const juce::ARAStoreObjectsFilter* filter) override;

private:
    mutable juce::SpinLock stateLock;
    std::shared_ptr<const RenderedEditBuffer> editedBuffer;
    juce::String savedProjectJson;
    std::atomic<bool> bypassed { false };
    std::atomic<uint64_t> sourceRevision { 0 };
};
