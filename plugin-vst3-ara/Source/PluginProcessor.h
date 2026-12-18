#pragma once

#include <JuceHeader.h>
#include "ARADocumentController.h"

struct HostTransportSnapshot
{
    bool playing = false;
    double timeSec = 0.0;
    double bpm = 120.0;
};

struct TransferStateSnapshot
{
    bool armed = false;
    bool recording = false;
    double durationSec = 0.0;
    uint64_t revision = 0;
    bool hasData = false;
    double startSec = 0.0;
};

class MelodyneAudioProcessor : public juce::AudioProcessor,
                               public juce::AudioProcessorARAExtension
{
public:
    static constexpr double kMaxDurationSec = 600.0;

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

    /** Called by the WebView editor when the user commits edits (single or chunked). */
    bool applyRenderedWavBase64 (const juce::String& wavBase64,
                                 const juce::String& projectJson,
                                 MelodyneARADocumentController* explicitController = nullptr);
    bool applyRenderedWavBytes (const void* data,
                                size_t sizeInBytes,
                                const juce::String& projectJson,
                                MelodyneARADocumentController* explicitController = nullptr);

    void beginCommit();
    void appendCommitChunk (const juce::String& wavBase64Part, const juce::String& jsonPart);
    bool finishCommit (MelodyneARADocumentController* explicitController = nullptr);
    uint64_t getCommitSeq() const noexcept { return commitSeq.load (std::memory_order_acquire); }
    bool getCommitOk() const noexcept { return commitOk.load (std::memory_order_acquire); }

    void setActiveTimelineAlignment (double offsetSec, bool aligned) noexcept;
    double getActiveTimelineOffsetSec() const noexcept { return activeTimelineOffsetSec.load (std::memory_order_relaxed); }

    void setBypass (bool shouldBypass, MelodyneARADocumentController* explicitController = nullptr);
    bool isBypassed() const noexcept;

    // Classic Melodyne-style live Transfer capture (works even when ARA2 is not bound)
    void startTransfer();
    void stopTransfer();
    void cancelTransfer();
    void drainTransferFifo();
    TransferStateSnapshot getTransferState() const noexcept;
    bool copyTransferWav (juce::MemoryBlock& outWav,
                          double& outSampleRate,
                          double& outDurationSec,
                          double& outStartSec) const;

    HostTransportSnapshot getTransportSnapshot() const noexcept;
    juce::String getSavedProjectJson (MelodyneARADocumentController* explicitController = nullptr) const;

    MelodyneARADocumentController* getMelodyneARAController() const noexcept;

private:
    bool captureTransferIfArmed (const juce::AudioBuffer<float>& buffer) noexcept;
    void drainFifoSamples (bool appendToCapture);

    std::atomic<bool> hostPlaying { false };
    std::atomic<double> hostTimeSec { 0.0 };
    std::atomic<double> hostBpm { 120.0 };
    std::atomic<bool> standaloneBypass { false };
    std::atomic<double> activeTimelineOffsetSec { 0.0 };
    std::atomic<bool> activeAlignedToTimeline { true };
    double currentSampleRate = 48000.0;

    mutable juce::SpinLock nonAraLock;
    std::shared_ptr<const RenderedEditBuffer> nonAraEditedBuffer;
    juce::String nonAraProjectJson;

    // Lock-free SPSC ring buffer for Transfer mode (audio thread writes, message thread drains)
    static constexpr int kTransferRingSamples = 131072;
    juce::AbstractFifo transferFifo { kTransferRingSamples };
    juce::AudioBuffer<float> transferRing { 2, kTransferRingSamples };
    std::atomic<bool> transferArmed { false };
    std::atomic<bool> transferRecording { false };
    std::atomic<bool> transferSeenPlay { false };
    std::atomic<double> transferStartSec { 0.0 };
    std::atomic<double> transferSampleRate { 48000.0 };
    std::atomic<int> transferChannels { 2 };
    std::atomic<double> liveTransferDurSec { 0.0 };
    std::atomic<uint64_t> transferRevision { 0 };
    std::atomic<bool> transferHasData { false };

    // Message-thread Transfer accumulation & finalized WAV storage
    std::vector<float> captureL;
    std::vector<float> captureR;
    mutable juce::CriticalSection transferWavLock;
    juce::MemoryBlock capturedWav;
    double capturedSampleRate = 48000.0;
    double capturedDurationSec = 0.0;
    double capturedStartSec = 0.0;

    // Message-thread chunked commit assembly
    juce::MemoryBlock pendingCommitWavBytes;
    std::string pendingCommitJson;
    std::atomic<uint64_t> commitSeq { 0 };
    std::atomic<bool> commitOk { false };

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (MelodyneAudioProcessor)
};
