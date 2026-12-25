#pragma once

#include <JuceHeader.h>
#include "ARADocumentController.h"

struct HostTransportSnapshot
{
    bool playing = false;
    double timeSec = 0.0;
    double bpm = 120.0;
    int timeSigNum = 4;
    int timeSigDen = 4;
    bool hasTempo = false;
    bool hasTimeSig = false;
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
#if JucePlugin_Enable_ARA
                               public juce::AudioProcessorARAExtension,
#endif
                               private juce::Timer
{
public:
    static constexpr double kMaxDurationSec = 600.0;

    MelodyneAudioProcessor();
    ~MelodyneAudioProcessor() override;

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

    bool applyRenderedWavBase64 (const juce::String& wavBase64,
                                 const juce::String& projectJson,
                                 MelodyneARADocumentController* explicitController = nullptr);
    bool applyRenderedWavBytes (const void* data,
                                size_t sizeInBytes,
                                const juce::String& projectJson,
                                MelodyneARADocumentController* explicitController = nullptr,
                                bool isPatch = false,
                                double patchStartSec = 0.0);

    // Chunked commit assembly (supports both postMessage and resource-provider URL-safe base64)
    void beginCommit (bool isPatch = false, double patchStartSec = 0.0);
    void appendCommitChunk (const juce::String& wavBase64Part, const juce::String& jsonPart, bool urlSafe = false);
    void appendCommitJsonBase64Url (const juce::String& jsonBase64UrlPart);
    bool finishCommit (MelodyneARADocumentController* explicitController = nullptr);
    void bumpCommitPing() noexcept { commitPingSeq.fetch_add (1, std::memory_order_release); }

    uint64_t getCommitSeq() const noexcept { return commitSeq.load (std::memory_order_acquire); }
    uint64_t getCommitPingSeq() const noexcept { return commitPingSeq.load (std::memory_order_acquire); }
    bool getCommitOk() const noexcept { return commitOk.load (std::memory_order_acquire); }
    juce::String getCommitError() const;
    bool hasEditedAudio (MelodyneARADocumentController* explicitController = nullptr) const noexcept;
    int getEditedNumSamples (MelodyneARADocumentController* explicitController = nullptr) const noexcept;
    const char* getCommitTargetMode (MelodyneARADocumentController* explicitController = nullptr) const noexcept;
    void clearEditedAudio (MelodyneARADocumentController* explicitController = nullptr);

    void setActiveTimelineAlignment (double offsetSec, bool aligned) noexcept;
    double getActiveTimelineOffsetSec() const noexcept { return activeTimelineOffsetSec.load (std::memory_order_relaxed); }

    void setBypass (bool shouldBypass, MelodyneARADocumentController* explicitController = nullptr);
    bool isBypassed() const noexcept;

    // Processor-owned live Transfer capture (keeps running even when the editor window is closed)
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
    const void* getTrackEditKey() const noexcept;
    void attachPendingRestoredToAra (MelodyneARADocumentController* explicitController = nullptr);
    bool isAraActive() const noexcept;

private:
    void timerCallback() override;
    bool captureTransferIfArmed (const juce::AudioBuffer<float>& buffer) noexcept;
    void drainFifoSamples (bool appendToCapture);
    void setCommitError (const juce::String& err);
    void persistEditedBufferToDiskIfDirty();
    void updateTimerRunning();

    std::atomic<bool> hostPlaying { false };
    std::atomic<double> hostTimeSec { 0.0 };
    std::atomic<double> hostBpm { 120.0 };
    std::atomic<int> hostTimeSigNum { 4 };
    std::atomic<int> hostTimeSigDen { 4 };
    std::atomic<bool> hostHasTempo { false };
    std::atomic<bool> hostHasTimeSig { false };
    std::atomic<bool> standaloneBypass { false };
    std::atomic<double> activeTimelineOffsetSec { 0.0 };
    std::atomic<bool> activeAlignedToTimeline { true };
    double currentSampleRate = 48000.0;

    mutable juce::SpinLock nonAraLock;
    std::shared_ptr<const RenderedEditBuffer> nonAraEditedBuffer;
    std::shared_ptr<const RenderedEditBuffer> pendingRestoredAraBuffer;
    juce::String nonAraProjectJson;
    juce::String lastCommitError;
    bool editedDiskDirty = false;
    juce::String transferCacheId;
    juce::String editedCacheId;

    // Lock-free SPSC ring buffer for Transfer mode (audio thread writes, processor timer drains)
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
    mutable juce::CriticalSection transferDrainLock;
    std::vector<float> captureL;
    std::vector<float> captureR;
    mutable juce::CriticalSection transferWavLock;
    juce::MemoryBlock capturedWav;
    double capturedSampleRate = 48000.0;
    double capturedDurationSec = 0.0;
    double capturedStartSec = 0.0;

    // Chunked commit assembly (guarded because resource provider and WebView events may run on different threads)
    mutable juce::CriticalSection commitLock;
    juce::MemoryBlock pendingCommitWavBytes;
    std::string pendingCommitJson;
    bool pendingCommitIsPatch = false;
    double pendingCommitPatchStartSec = 0.0;
    bool pendingCommitFailed = false;
    std::atomic<uint64_t> commitSeq { 0 };
    std::atomic<uint64_t> commitPingSeq { 0 };
    std::atomic<bool> commitOk { false };
    std::shared_ptr<std::atomic<bool>> aliveFlag = std::make_shared<std::atomic<bool>> (true);

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (MelodyneAudioProcessor)
};
