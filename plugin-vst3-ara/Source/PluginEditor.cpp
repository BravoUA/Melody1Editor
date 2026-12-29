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

#if JucePlugin_Enable_ARA
uint64_t applyRefreshNonce (uint64_t sig, uint64_t nonce) noexcept
{
    if (sig == 0)
        return 0;
    const uint64_t mixed = sig ^ (nonce * 0x9e3779b97f4a7c15ULL);
    return mixed == 0 ? 1 : mixed;
}
#endif
} // namespace

MelodyneAudioProcessorEditor::MelodyneAudioProcessorEditor (MelodyneAudioProcessor& processor)
    : AudioProcessorEditor (&processor),
#if JucePlugin_Enable_ARA
      AudioProcessorEditorARAExtension (&processor),
#endif
      audioProcessor (processor)
{
    // Load embedded webui.zip created from the Vite React dist/ folder
    zipStream = std::make_unique<juce::MemoryInputStream> (MelodyneWebUI::webui_zip,
                                                           static_cast<size_t> (MelodyneWebUI::webui_zipSize),
                                                           false);
    webUiZip = std::make_unique<juce::ZipFile> (zipStream.get(), false);

    auto options = juce::WebBrowserComponent::Options{}
#if JUCE_WINDOWS
                       .withBackend (juce::WebBrowserComponent::Options::Backend::webview2)
                       .withWinWebView2Options (
                           juce::WebBrowserComponent::Options::WinWebView2{}
                               .withUserDataFolder (
                                   juce::File::getSpecialLocation (juce::File::userApplicationDataDirectory)
                                       .getChildFile ("BravoUA")
                                       .getChildFile ("New_Melodyne")
                                       .getChildFile ("WebView2"))
                               .withStatusBarDisabled())
#endif
                       .withNativeIntegrationEnabled()
                       .withUserScript ("window.__MELODYNE_JUCE_HOST__ = true;")
                       .withResourceProvider ([this] (const juce::String& url) { return provideResource (url); })
                       .withEventListener ("commitPing", [this] (const juce::var&) {
                           audioProcessor.bumpCommitPing();
                       })
                       .withEventListener ("commitBegin", [this] (const juce::var& payload) {
                           bool isPatch = false;
                           double patchStartSec = 0.0;
                           if (auto* obj = payload.getDynamicObject())
                           {
                               isPatch = obj->getProperty ("mode").toString() == "patch";
                               patchStartSec = static_cast<double> (obj->getProperty ("patchStartSec"));
                           }
                           audioProcessor.beginCommit (isPatch, patchStartSec);
                       })
                       .withEventListener ("commitChunk", [this] (const juce::var& payload) {
                           if (auto* obj = payload.getDynamicObject())
                           {
                               const auto wavPart = obj->getProperty ("wav").toString();
                               const auto jsonPart = obj->getProperty ("json").toString();
                               audioProcessor.appendCommitChunk (wavPart, jsonPart, false);
                           }
                       })
                       .withEventListener ("commitEnd", [this] (const juce::var&) {
                           auto* controller = resolveARAController();
                           const bool ok = audioProcessor.finishCommit (controller);
                           if (webView != nullptr)
                           {
                               juce::DynamicObject::Ptr res = new juce::DynamicObject();
                               res->setProperty ("ok", ok);
                               res->setProperty ("err", audioProcessor.getCommitError());
                               res->setProperty ("mode", audioProcessor.getCommitTargetMode (controller));
                               res->setProperty ("samples", audioProcessor.getEditedNumSamples (controller));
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

#if JUCE_IOS
    setResizable (true, false);
    setResizeLimits (320, 320, 2732, 2732);
    setSize (1024, 700);
#else
    setResizable (true, true);
    setResizeLimits (980, 620, 2560, 1440);
    setSize (1280, 780);
#endif
}

MelodyneAudioProcessorEditor::~MelodyneAudioProcessorEditor()
{
    // Note: Transfer stays active inside MelodyneAudioProcessor even when this window is closed.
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
#if JucePlugin_Enable_ARA
    MelodyneARADocumentController* controller = audioProcessor.getMelodyneARAController();
    if (controller == nullptr && isARAEditorView())
    {
        if (auto* ev = getARAEditorView())
            controller = juce::ARADocumentControllerSpecialisation::getSpecialisedDocumentController<MelodyneARADocumentController> (
                ev->getDocumentController());
    }
    return controller;
#else
    return nullptr;
#endif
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
        audioProcessor.attachPendingRestoredToAra (controller);

        AraSourceInfo araInfo;
        uint64_t effectiveSig = 0;
        bool araBound = false;
#if JucePlugin_Enable_ARA
        araBound = audioProcessor.isAraActive() || isARAEditorView() || controller != nullptr;
        if (controller != nullptr)
        {
            araInfo = controller->inspectPrimarySource (audioProcessor.getPlaybackRenderer());
            effectiveSig = applyRefreshNonce (araInfo.signature, manualRefreshNonce);
        }
#endif

        const auto transfer = audioProcessor.getTransferState();
        const auto transport = audioProcessor.getTransportSnapshot();
        const auto savedJson = audioProcessor.getSavedProjectJson (controller);

        juce::DynamicObject::Ptr obj = new juce::DynamicObject();
        obj->setProperty ("isAraBound", araBound);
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
        obj->setProperty ("hasEditedAudio", audioProcessor.hasEditedAudio (controller));
        if (includeProject)
            obj->setProperty ("savedProjectJson", savedJson);
        obj->setProperty ("playing", transport.playing);
        obj->setProperty ("timeSec", transport.timeSec);
        obj->setProperty ("bpm", transport.bpm);
        obj->setProperty ("timeSigNum", transport.timeSigNum);
        obj->setProperty ("timeSigDen", transport.timeSigDen);
        obj->setProperty ("hasHostTempo", transport.hasTempo);
        obj->setProperty ("hasHostTimeSig", transport.hasTimeSig);
        obj->setProperty ("activeOffsetSec", audioProcessor.getActiveTimelineOffsetSec());
        obj->setProperty ("commitSeq", juce::String (audioProcessor.getCommitSeq()));
        obj->setProperty ("commitPingSeq", juce::String (audioProcessor.getCommitPingSeq()));
        obj->setProperty ("commitOk", audioProcessor.getCommitOk());
        obj->setProperty ("commitError", audioProcessor.getCommitError());
        obj->setProperty ("bypassed", audioProcessor.isBypassed());
        bool hasRenderer = false;
#if JucePlugin_Enable_ARA
        hasRenderer = (audioProcessor.getPlaybackRenderer() != nullptr);
#endif
        obj->setProperty ("hasPlaybackRenderer", hasRenderer);
        obj->setProperty ("editedSamples", audioProcessor.getEditedNumSamples (controller));
        obj->setProperty ("editedOffsetSec", audioProcessor.getActiveTimelineOffsetSec());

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

#if JucePlugin_Enable_ARA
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
#endif
        return std::nullopt;
    }

    // 3. Guaranteed URL-safe base64 upload fallback over withResourceProvider
    //    (works identically on Windows WebView2 and macOS/iOS WKWebView even without postMessage)
    if (rel.startsWith ("__melodyne/up/"))
    {
        const auto rest = rel.substring (juce::String ("__melodyne/up/").length());
        const auto parts = juce::StringArray::fromTokens (rest, "/", "");
        const auto op = parts.size() > 0 ? parts[0] : juce::String();

        juce::DynamicObject::Ptr res = new juce::DynamicObject();
        if (op == "begin")
        {
            if (parts.size() < 3)
            {
                res->setProperty ("ok", false);
                res->setProperty ("err", "bad_args");
            }
            else
            {
                const bool isPatch = (parts[1] == "patch");
                const double offsetMs = parts[2].getDoubleValue();
                audioProcessor.beginCommit (isPatch, offsetMs / 1000.0);
                res->setProperty ("ok", true);
            }
        }
        else if (op == "wav")
        {
            if (parts.size() < 2)
            {
                res->setProperty ("ok", false);
                res->setProperty ("err", "bad_args");
            }
            else
            {
                audioProcessor.appendCommitChunk (parts[1], {}, true);
                const auto err = audioProcessor.getCommitError();
                res->setProperty ("ok", err.isEmpty());
                if (err.isNotEmpty())
                    res->setProperty ("err", err);
            }
        }
        else if (op == "json")
        {
            if (parts.size() < 2)
            {
                res->setProperty ("ok", false);
                res->setProperty ("err", "bad_args");
            }
            else
            {
                audioProcessor.appendCommitJsonBase64Url (parts[1]);
                const auto err = audioProcessor.getCommitError();
                res->setProperty ("ok", err.isEmpty());
                if (err.isNotEmpty())
                    res->setProperty ("err", err);
            }
        }
        else if (op == "end")
        {
            auto* controller = resolveARAController();
            const bool ok = audioProcessor.finishCommit (controller);
            res->setProperty ("ok", ok);
            res->setProperty ("err", audioProcessor.getCommitError());
            res->setProperty ("seq", juce::String (audioProcessor.getCommitSeq()));
            res->setProperty ("mode", audioProcessor.getCommitTargetMode (controller));
            res->setProperty ("samples", audioProcessor.getEditedNumSamples (controller));
        }
        else
        {
            res->setProperty ("ok", false);
            res->setProperty ("err", "unknown_op");
        }
        return makeJsonResource (juce::var (res.get()));
    }

    // 4. Virtual command endpoint (works independently of window.__JUCE__.backend)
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
        else if (cmd.startsWith ("resetAlignment"))
            audioProcessor.setActiveTimelineAlignment (0.0, true);
        else if (cmd.startsWith ("refreshAra"))
        {
            ++manualRefreshNonce;
            cachedAraSignature = 0;
            cachedAraWav.reset();
            audioProcessor.clearEditedAudio (resolveARAController());
        }

        juce::DynamicObject::Ptr okObj = new juce::DynamicObject();
        okObj->setProperty ("ok", true);
        return makeJsonResource (juce::var (okObj.get()));
    }

    // 5. Embedded React UI assets from webui.zip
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
