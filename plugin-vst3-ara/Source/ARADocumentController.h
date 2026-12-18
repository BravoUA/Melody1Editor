#pragma once

#include <JuceHeader.h>
#include <atomic>
#include <cstdint>
#include <map>
#include <memory>
#include <string>
#include <type_traits>
#include <vector>

/**
 * Immutable stereo/mono audio buffer rendered from the Melodyne editor UI.
 * Swapped via shared_ptr under a tiny SpinLock so the real-time audio thread never allocates.
 */
struct RenderedEditBuffer
{
    juce::AudioBuffer<float> audio;
    double sampleRate = 48000.0;
    double timelineOffsetSec = 0.0;
    bool alignedToTimeline = true;
};

struct AraSourceInfo
{
    bool hasSource = false;
    uint64_t signature = 0;
    juce::String name;
    double sampleRate = 48000.0;
    double durationSec = 0.0;
};

#if JucePlugin_Enable_ARA

class MelodyneARADocumentController;

/**
 * Plays back ARA2 playback regions in REAPER.
 * Outputs the edited buffer belonging to THIS track/renderer (unless bypassed),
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
                        juce::ARARenderer::AlwaysNonRealtime alwaysNonRealtime) override;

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
 * Owns the shared ARA2 document state for a DAW project, while isolating
 * edited PCM audio and bypass state per playback renderer (per track/instance)
 * so multiple tracks never overwrite each other.
 */
class MelodyneARADocumentController : public juce::ARADocumentControllerSpecialisation
{
public:
    static constexpr double kMaxDurationSec = 600.0;

    using juce::ARADocumentControllerSpecialisation::ARADocumentControllerSpecialisation;

    void setEditedAudio (const void* trackKey,
                         std::shared_ptr<const RenderedEditBuffer> nextBuffer,
                         const juce::String& projectJson);

    void clearEditedAudio (const void* trackKey);

    std::shared_ptr<const RenderedEditBuffer> getEditedAudio (const void* trackKey) const noexcept;
    bool hasEditedAudio (const void* trackKey) const noexcept;

    void setBypass (const void* trackKey, bool shouldBypass);
    bool isBypassed (const void* trackKey) const noexcept;

    juce::String getSavedProjectJson() const;

    /** Increments whenever the host updates an audio source's properties or sample access. */
    uint64_t getSourceRevision() const noexcept { return sourceRevision.load (std::memory_order_acquire); }

    /**
     * Inspects the primary ARA audio source(s) for the given playback renderer
     * (falling back to document audio sources) and computes a live signature.
     * Call on the message thread.
     */
    AraSourceInfo inspectPrimarySource (juce::ARAPlaybackRenderer* preferredRenderer);

    /**
     * Renders the primary ARA playback regions (or primary audio source if no regions
     * are assigned yet) into a 16-bit PCM WAV MemoryBlock (capped at 600s).
     * Call on the message thread.
     */
    bool renderPrimarySourceToWavBytes (juce::ARAPlaybackRenderer* preferredRenderer,
                                        juce::MemoryBlock& outWav,
                                        AraSourceInfo& outInfo,
                                        double& outTimelineOffsetSec,
                                        bool& outAlignedToTimeline);

protected:
    juce::ARAPlaybackRenderer* doCreatePlaybackRenderer() override;

    void didUpdateAudioSourceProperties (juce::ARAAudioSource* audioSource) noexcept override;
    void didEnableAudioSourceSamplesAccess (juce::ARAAudioSource* audioSource, bool isEnabled) noexcept override;

    bool doRestoreObjectsFromStream (juce::ARAInputStream& input,
                                     const juce::ARARestoreObjectsFilter* filter) override;
    bool doStoreObjectsToStream (juce::ARAOutputStream& output,
                                 const juce::ARAStoreObjectsFilter* filter) override;

private:
    struct TrackEditEntry
    {
        const void* key = nullptr;
        std::shared_ptr<const RenderedEditBuffer> buffer;
        bool bypassed = false;
    };

    mutable juce::SpinLock stateLock;
    std::vector<TrackEditEntry> trackEdits;
    juce::String savedProjectJson;
    std::atomic<uint64_t> sourceRevision { 0 };

    // Per-renderer cached metadata so frequent polling avoids reopening ARAAudioSourceReader
    struct InspectCacheEntry
    {
        uint64_t key = 0;
        AraSourceInfo info;
    };
    std::map<const void*, InspectCacheEntry> inspectCache;
};

#else

class MelodyneARADocumentController {};

#endif
