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
                       .withResourceProvider ([this] (const juce::String& url) { return provideResource (url); })
                       .withEventListener ("uiReady", [this] (const juce::var&) {
                           uiReady = true;
                           lastPushedRevision = 0;
                           pushHostStateToUI();
                       })
                       .withEventListener ("commitRenderedAudio", [this] (const juce::var& payload) {
                           if (auto* obj = payload.getDynamicObject())
                           {
                               const auto wavB64 = obj->getProperty ("wavBase64").toString();
                               const auto json = obj->getProperty ("projectJson").toString();
                               const bool ok = audioProcessor.applyRenderedWavBase64 (wavB64, json);
                               if (webView != nullptr)
                               {
                                   auto res = new juce::DynamicObject();
                                   res->setProperty ("ok", ok);
                                   webView->emitEventIfBrowserIsVisible ("commitAck", juce::var (res));
                               }
                           }
                       })
                       .withEventListener ("setBypass", [this] (const juce::var& payload) {
                           if (auto* obj = payload.getDynamicObject())
                               audioProcessor.setBypass (static_cast<bool> (obj->getProperty ("bypass")));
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

std::optional<juce::WebBrowserComponent::Resource> MelodyneAudioProcessorEditor::provideResource (const juce::String& urlPath)
{
    if (webUiZip == nullptr)
        return std::nullopt;

    juce::String rel = juce::URL::removeEscapeChars (urlPath);
    if (rel.startsWithChar ('/'))
        rel = rel.substring (1);
    if (rel.containsChar ('?'))
        rel = rel.upToFirstOccurrenceOf ("?", false, false);
    if (rel.isEmpty())
        rel = "index.html";

    int entryIndex = webUiZip->getIndexOfFileName (rel, true);
    if (entryIndex < 0)
        entryIndex = webUiZip->getIndexOfFileName ("index.html", true);
    if (entryIndex < 0)
        return std::nullopt;

    std::unique_ptr<juce::InputStream> entryStream (webUiZip->createStreamForEntry (entryIndex));
    if (entryStream == nullptr)
        return std::nullopt;

    juce::MemoryBlock bytes;
    entryStream->readIntoMemoryBlock (bytes);

    auto* raw = static_cast<const std::byte*> (bytes.getData());
    std::vector<std::byte> vec (raw, raw + bytes.getSize());
    const auto* entry = webUiZip->getEntry (entryIndex);
    const auto mime = getMimeTypeForPath (entry != nullptr ? entry->filename : rel);

    return juce::WebBrowserComponent::Resource { std::move (vec), mime };
}

void MelodyneAudioProcessorEditor::pushHostStateToUI()
{
    if (! uiReady || webView == nullptr)
        return;

    // 1. Restore saved Melodyne project JSON if present (e.g. reopening a REAPER .rpp file)
    const auto savedJson = audioProcessor.getSavedProjectJson();
    if (savedJson.isNotEmpty() && lastPushedRevision == 0)
    {
        auto obj = new juce::DynamicObject();
        obj->setProperty ("projectJson", savedJson);
        webView->emitEventIfBrowserIsVisible ("restoreProject", juce::var (obj));
    }

    // 2. Push ARA2 host audio clip whenever a new audio source becomes ready
    if (auto* controller = audioProcessor.getMelodyneARAController())
    {
        const auto rev = controller->getSourceRevision();
        if (rev != lastPushedRevision)
        {
            juce::String name, wavB64;
            double sr = 48000.0, dur = 0.0;
            if (controller->readPrimarySourceAsWavBase64 (name, sr, dur, wavB64))
            {
                lastPushedRevision = rev;
                auto obj = new juce::DynamicObject();
                obj->setProperty ("name", name);
                obj->setProperty ("sampleRate", sr);
                obj->setProperty ("durationSec", dur);
                obj->setProperty ("bpm", audioProcessor.getTransportSnapshot().bpm);
                obj->setProperty ("wavBase64", wavB64);
                webView->emitEventIfBrowserIsVisible ("araAudioLoaded", juce::var (obj));
            }
        }
    }
}

void MelodyneAudioProcessorEditor::timerCallback()
{
    if (! uiReady || webView == nullptr)
        return;

    pushHostStateToUI();

    const auto snap = audioProcessor.getTransportSnapshot();
    if (snap.playing != lastPlaying || std::abs (snap.timeSec - lastTimeSec) > 0.008)
    {
        lastPlaying = snap.playing;
        lastTimeSec = snap.timeSec;
        auto obj = new juce::DynamicObject();
        obj->setProperty ("playing", snap.playing);
        obj->setProperty ("timeSec", snap.timeSec);
        obj->setProperty ("bpm", snap.bpm);
        webView->emitEventIfBrowserIsVisible ("hostTransport", juce::var (obj));
    }
}
