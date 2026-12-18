import cmakeLists from '../../plugin-vst3-ara/CMakeLists.txt?raw';
import araHeader from '../../plugin-vst3-ara/Source/ARADocumentController.h?raw';
import araSource from '../../plugin-vst3-ara/Source/ARADocumentController.cpp?raw';
import procHeader from '../../plugin-vst3-ara/Source/PluginProcessor.h?raw';
import procSource from '../../plugin-vst3-ara/Source/PluginProcessor.cpp?raw';
import edHeader from '../../plugin-vst3-ara/Source/PluginEditor.h?raw';
import edSource from '../../plugin-vst3-ara/Source/PluginEditor.cpp?raw';
import buildBat from '../../plugin-vst3-ara/build-windows.bat?raw';
import readmeUk from '../../plugin-vst3-ara/README_UK.md?raw';
import ghWorkflow from '../../.github/workflows/build-vst3-windows.yml?raw';
import iosWorkflow from '../../.github/workflows/build-ios.yml?raw';
import { buildZipBlob } from './zipBuilder';

/**
 * Packages the real JUCE 8 + ARA2 + WebView2/WKWebView C++ plugin project from the repo
 * into a downloadable ZIP archive.
 */
export function buildVst3AraSourceZip(): Blob {
  return buildZipBlob([
    { path: 'plugin-vst3-ara/CMakeLists.txt', content: cmakeLists },
    { path: 'plugin-vst3-ara/Source/ARADocumentController.h', content: araHeader },
    { path: 'plugin-vst3-ara/Source/ARADocumentController.cpp', content: araSource },
    { path: 'plugin-vst3-ara/Source/PluginProcessor.h', content: procHeader },
    { path: 'plugin-vst3-ara/Source/PluginProcessor.cpp', content: procSource },
    { path: 'plugin-vst3-ara/Source/PluginEditor.h', content: edHeader },
    { path: 'plugin-vst3-ara/Source/PluginEditor.cpp', content: edSource },
    { path: 'plugin-vst3-ara/build-windows.bat', content: buildBat },
    { path: 'plugin-vst3-ara/README_UK.md', content: readmeUk },
    { path: '.github/workflows/build-vst3-windows.yml', content: ghWorkflow },
    { path: '.github/workflows/build-ios.yml', content: iosWorkflow },
  ]);
}
