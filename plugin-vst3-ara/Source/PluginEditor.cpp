#include "PluginEditor.h"
#include "MelodyneWebUIData.h"

namespace
{
juce::String getMimeTypeForPath (const juce::String& path)
{
    const auto lower = path.toLowerCase();
    if (lower.endsWith (".html")) return "text/html; charset=utf-8";
    if (lower.endsWith (".js") || lower.endsWith (".mjs")) return "text/javascript; charset=utf-8";
    if (lower.endsWith (".css")) return "text/css; charset=utf-8";
    if (lower.endsWith (".json")) return "application/json; charset=utf-8";
    if (lower.endsWith (".svg")) return "image/svg+xml";
    if (lower.endsWith (".png")) return "image/png";
    if (lower.endsWith (".jpg") || lower.endsWith (".jpeg")) return "image/jpeg";
    if (lower.endsWith (".woff2")) return "font/woff2";
    if (lower.endsWith (".wasm")) return "application/wasm";
    return "application/octet-stream";
}

juce::WebBrowserComponent::Resource makeResource (const void* data, size_t size, const juce::String& mime)
{
    std::vector<std::byte> vec;
    if (data != nullptr && size > 0)
    {
        auto* raw = static_cast<const std::byte*> (data);
        vec.assign (raw, raw + size);
    }
    return juce::WebBrowserComponent::Resource { std::move (vec), mime };
}

juce::WebBrowserComponent::Resource makeJsonResource (const juce::var& value)
{
    const auto text = juce::JSON::toString (value, true);
    return makeResource (text.toRawUTF8(), text.getNumBytesAsUTF8(), "application/json; charset=utf-8");
}

uint64_t applyRefreshNonce (uint64_t sig, uint64_t nonce) noexcept
{
    if (sig == 0)
        return 0;
    const uint64_t mixed = sig ^ (nonce * 0x9e3779b97f4a7c15ULL);
    return mixed == 0 ? 1 : mixed;
}
} // namespace

MelodyneAudioProcessorEditor::MelodyneAudioProcessorEditor (MelodyneAudioProcessor& processor)
    : AudioProcessorEditor (&processor),
      AudioProcessorEditorARAExtension (&processor),
      audioProcessor (processor)
{
    // Load embedded webui.zip created from the Vite React dist/ folder
    zipStream = std::make_unique<juce::MemoryInputStream> (MelodyneWebUI::webui_zip,
                                                           static_cast<size_t> (MelodyneWebUI::webui_zipSize),
                                                           false);
    webUiZip = std::make_unique<juce::ZipFile> (zipStream.get(), false);

    auto userDataDir = juce::File::getSpecialLocation (juce::File::userApplicationDataDirectory)
                           .getChildFile ("Melodyne5Editor")
                           .getChildFile ("WebView2");

    auto options = juce::WebBrowserComponent::Options{}
                       .withBackend (juce::WebBrowserComponent::Options::Backend::webview2)
                       .withWinWebView2Options (
                           juce::WebBrowserComponent::Options::WinWebView2{}
                               .withUserDataFolder (userDataDir)
                               .withStatusBarDisabled())
                       .withNativeIntegrationEnabled()
                       .withUserScript ("window.__MELODYNE_JUCE_HOST__ = true;")
                       .withResourceProvider ([this] (const juce::String& url) { return provideResource (url); })
                       .withEventListener ("commitBegin", [this] (const juce::var&) {
                           audioProcessor.beginCommit();
                       })
                       .withEventListener ("commitChunk", [this] (const juce::var& payload) {
                           if (auto* obj = payload.getDynamicObject())
                           {
                               const auto wavPart = obj->getProperty ("wav").toString();
                               const auto jsonPart = obj->getProperty ("json").toString();
                               audioProcessor.appendCommitChunk (wavPart, jsonPart);
                           }
                       })
                       .withEventListener ("commitEnd", [this] (const juce::var&) {
                           const bool ok = audioProcessor.finishCommit (resolveARAController());
                           if (webView != nullptr)
                           {
                               juce::DynamicObject::Ptr res = new juce::DynamicObject();
                               res->setProperty ("ok", ok);
                               webView->emitEventIfBrowserIsVisible ("commitAck", juce::var (res.get()));
                           }
                       })
                       .withEventListener ("commitRenderedAudio", [this] (const juce::var& payload) {
                           if (auto* obj = payload.getDynamicObject())
                           {
                               const auto wavB64 = obj->getProperty ("wavBase64").toString();
                               const auto json = obj->getProperty ("projectJson").toString();
                               const bool ok = audioProcessor.applyRenderedWavBase64 (wavB64, json, resolveARAController());
                               if (webView != nullptr)
                               {
                                   juce::DynamicObject::Ptr res = new juce::DynamicObject();
                                   res->setProperty ("ok", ok);
                                   webView->emitEventIfBrowserIsVisible ("commitAck", juce::var (res.get()));
                               }
                           }
                       })
                       .withEventListener ("setBypass", [this] (const juce::var& payload) {
                           if (auto* obj = payload.getDynamicObject())
                               audioProcessor.setBypass (static_cast<bool> (obj->getProperty ("bypass")),
                                                         resolveARAController());
                       })
                       .withEventListener ("startTransfer", [this] (const juce::var&) {
                           audioProcessor.startTransfer();
                       })
                       .withEventListener ("stopTransfer", [this] (const juce::var&) {
                           audioProcessor.stopTransfer();
                       })
                       .withEventListener ("cancelTransfer", [this] (const juce::var&) {
                           audioProcessor.cancelTransfer();
                       });

    webView = std::make_unique<juce::WebBrowserComponent> (options);
    addAndMakeVisible (*webView);
    webView->goToURL (juce::WebBrowserComponent::getResourceProviderRoot());

    setResizable (true, true);
    setResizeLimits (980, 620, 2560, 1440);
    setSize (1280, 780);

    startTimerHz (30);
}

MelodyneAudioProcessorEditor::~MelodyneAudioProcessorEditor()
{
    stopTimer();
    const auto ts = audioProcessor.getTransferState();
    if (ts.armed)
    {
        if (ts.durationSec > 0.2)
            audioProcessor.stopTransfer();
        else
            audioProcessor.cancelTransfer();
    }
    webView.reset();
    webUiZip.reset();
    zipStream.reset();
}

void MelodyneAudioProcessorEditor::paint (juce::Graphics& g)
{
    g.fillAll (juce::Colour (0xff1d2024));
}

void MelodyneAudioProcessorEditor::resized()
{
    if (webView != nullptr)
        webView->setBounds (getLocalBounds());
}

MelodyneARADocumentController* MelodyneAudioProcessorEditor::resolveARAController() const noexcept
{
    if (auto* c = audioProcessor.getMelodyneARAController())
        return c;
    if (isARAEditorView())
    {
        if (auto* ev = getARAEditorView())
            return juce::ARADocumentControllerSpecialisation::getSpecialisedDocumentController<MelodyneARADocumentController> (
                ev->getDocumentController());
    }
    return nullptr;
}

std::optional<juce::WebBrowserComponent::Resource> MelodyneAudioProcessorEditor::provideResource (const juce::String& urlPath)
{
    juce::String pathPart = urlPath;
    const int qIdx = urlPath.indexOfChar ('?');
    if (qIdx >= 0)
        pathPart = urlPath.substring (0, qIdx);

    juce::String rel = juce::URL::removeEscapeChars (pathPart);
    if (rel.startsWithChar ('/'))
        rel = rel.substring (1);

    // 1. Virtual state endpoint (polled by React; encodes cache-buster/flag in path)
    if (rel.startsWith ("__melodyne/state"))
    {
        const bool includeProject = rel.startsWith ("__melodyne/state-full");
        auto* controller = resolveARAController();
        AraSourceInfo araInfo;
        if (controller != nullptr)
            araInfo = controller->inspectPrimarySource (audioProcessor.getPlaybackRenderer());

        const auto transfer = audioProcessor.getTransferState();
        const auto transport = audioProcessor.getTransportSnapshot();
        const auto savedJson = audioProcessor.getSavedProjectJson (controller);
        const uint64_t effectiveSig = applyRefreshNonce (araInfo.signature, manualRefreshNonce);

        juce::DynamicObject::Ptr obj = new juce::DynamicObject();
        obj->setProperty ("isAraBound", audioProcessor.isBoundToARA() || controller != nullptr);
        obj->setProperty ("araSignature", juce::String (effectiveSig));
        obj->setProperty ("araName", araInfo.name);
        obj->setProperty ("araSampleRate", araInfo.sampleRate);
        obj->setProperty ("araDurationSec", araInfo.durationSec);
        obj->setProperty ("transferArmed", transfer.armed);
        obj->setProperty ("transferRecording", transfer.recording);
        obj->setProperty ("transferSec", transfer.durationSec);
        obj->setProperty ("transferRevision", juce::String (transfer.revision));
        obj->setProperty ("hasTransfer", transfer.hasData);
        obj->setProperty ("hasSavedProject", savedJson.isNotEmpty());
        if (includeProject)
            obj->setProperty ("savedProjectJson", savedJson);
        obj->setProperty ("playing", transport.playing);
        obj->setProperty ("timeSec", transport.timeSec);
        obj->setProperty ("bpm", transport.bpm);
        obj->setProperty ("activeOffsetSec", audioProcessor.getActiveTimelineOffsetSec());
        obj->setProperty ("commitSeq", juce::String (audioProcessor.getCommitSeq()));
        obj->setProperty ("commitOk", audioProcessor.getCommitOk());

        return makeJsonResource (juce::var (obj.get()));
    }

    // 2. Virtual raw binary WAV streaming endpoint (no base64 / IPC payload limits)
    if (rel.startsWith ("__melodyne/audio/"))
    {
        const auto rest = rel.substring (juce::String ("__melodyne/audio/").length());
        if (rest.startsWith ("transfer"))
        {
            juce::MemoryBlock wav;
            double sr = 48000.0, dur = 0.0, startSec = 0.0;
            if (! audioProcessor.copyTransferWav (wav, sr, dur, startSec))
                return std::nullopt;
            audioProcessor.setActiveTimelineAlignment (startSec, true);
            return makeResource (wav.getData(), wav.getSize(), "audio/wav");
        }

        if (rest.startsWith ("ara"))
        {
            auto* controller = resolveARAController();
            if (controller == nullptr)
                return std::nullopt;

            auto* renderer = audioProcessor.getPlaybackRenderer();
            AraSourceInfo info = controller->inspectPrimarySource (renderer);
            if (! info.hasSource)
                return std::nullopt;

            const uint64_t effectiveSig = applyRefreshNonce (info.signature, manualRefreshNonce);
            if (cachedAraSignature != effectiveSig || cachedAraWav.isEmpty())
            {
                if (! controller->renderPrimarySourceToWavBytes (renderer,
                                                                 cachedAraWav,
                                                                 info,
                                                                 cachedAraOffsetSec,
                                                                 cachedAraAlignedToTimeline))
                {
                    cachedAraSignature = 0;
                    cachedAraWav.reset();
                    return std::nullopt;
                }
                cachedAraSignature = effectiveSig;
            }

            audioProcessor.setActiveTimelineAlignment (cachedAraOffsetSec, cachedAraAlignedToTimeline);
            return makeResource (cachedAraWav.getData(), cachedAraWav.getSize(), "audio/wav");
        }

        return std::nullopt;
    }

    // 3. Virtual command endpoint (works independently of window.__JUCE__.backend)
    if (rel.startsWith ("__melodyne/cmd/"))
    {
        const auto cmd = rel.substring (juce::String ("__melodyne/cmd/").length());
        if (cmd.startsWith ("startTransfer"))
            audioProcessor.startTransfer();
        else if (cmd.startsWith ("stopTransfer"))
            audioProcessor.stopTransfer();
        else if (cmd.startsWith ("cancelTransfer"))
            audioProcessor.cancelTransfer();
        else if (cmd.startsWith ("setBypass/1"))
            audioProcessor.setBypass (true, resolveARAController());
        else if (cmd.startsWith ("setBypass/0"))
            audioProcessor.setBypass (false, resolveARAController());
        else if (cmd.startsWith ("refreshAra"))
        {
            ++manualRefreshNonce;
            cachedAraSignature = 0;
            cachedAraWav.reset();
        }

        juce::DynamicObject::Ptr okObj = new juce::DynamicObject();
        okObj->setProperty ("ok", true);
        return makeJsonResource (juce::var (okObj.get()));
    }

    // 4. Embedded React UI assets from webui.zip
    if (webUiZip == nullptr)
        return std::nullopt;

    if (rel.isEmpty())
        rel = "index.html";

    int entryIndex = webUiZip->getIndexOfFileName (rel, true);
    if (entryIndex < 0)
    {
        entryIndex = webUiZip->getIndexOfFileName ("index.html", true);
        rel = "index.html";
    }
    if (entryIndex < 0)
        return std::nullopt;

    std::unique_ptr<juce::InputStream> entryStream (webUiZip->createStreamForEntry (entryIndex));
    if (entryStream == nullptr)
        return std::nullopt;

    juce::MemoryBlock bytes;
    entryStream->readIntoMemoryBlock (bytes);

    const auto* entry = webUiZip->getEntry (entryIndex);
    const auto mime = getMimeTypeForPath (entry != nullptr ? entry->filename : rel);

    // Inject synchronous host marker so React starts in DAW-ready mode before first paint
    if (rel.equalsIgnoreCase ("index.html"))
    {
        auto html = bytes.toString();
        const juce::String tag = "<script>window.__MELODYNE_JUCE_HOST__=true;</script>";
        if (html.containsIgnoreCase ("<head>"))
            html = html.replaceFirstOccurrenceOf ("<head>", "<head>" + tag, true);
        else
            html = tag + html;
        return makeResource (html.toRawUTF8(), html.getNumBytesAsUTF8(), "text/html; charset=utf-8");
    }

    return makeResource (bytes.getData(), bytes.getSize(), mime);
}

void MelodyneAudioProcessorEditor::timerCallback()
{
    audioProcessor.drainTransferFifo();
}
