cmake_minimum_required(VERSION 3.22)
project(Melodyne5Editor VERSION 1.0.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

include(FetchContent)

# 1. On Windows, download Microsoft.Web.WebView2 NuGet package directly (no nuget.exe needed)
#    Must run before FetchContent_MakeAvailable(JUCE ...) so JUCE sees JUCE_WEBVIEW2_PACKAGE_LOCATION.
if(MSVC)
    set(WEBVIEW2_VERSION "1.0.2903.40")
    set(WEBVIEW2_ROOT "${CMAKE_BINARY_DIR}/_deps/webview2")
    set(WEBVIEW2_PKG_DIR "${WEBVIEW2_ROOT}/Microsoft.Web.WebView2.${WEBVIEW2_VERSION}")
    set(WEBVIEW2_NUPKG "${WEBVIEW2_ROOT}/webview2.nupkg")

    if(NOT EXISTS "${WEBVIEW2_PKG_DIR}/build/native/include/WebView2.h")
        file(MAKE_DIRECTORY "${WEBVIEW2_PKG_DIR}")
        message(STATUS "Downloading Microsoft.Web.WebView2 ${WEBVIEW2_VERSION}...")
        file(DOWNLOAD
            "https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/${WEBVIEW2_VERSION}"
            "${WEBVIEW2_NUPKG}"
            SHOW_PROGRESS
            STATUS DOWNLOAD_STATUS
        )
        list(GET DOWNLOAD_STATUS 0 DOWNLOAD_CODE)
        if(NOT DOWNLOAD_CODE EQUAL 0)
            message(FATAL_ERROR "Failed to download WebView2 NuGet package: ${DOWNLOAD_STATUS}")
        endif()
        file(ARCHIVE_EXTRACT INPUT "${WEBVIEW2_NUPKG}" DESTINATION "${WEBVIEW2_PKG_DIR}")
    endif()

    # Point to the parent directory containing Microsoft.Web.WebView2.<version>
    set(JUCE_WEBVIEW2_PACKAGE_LOCATION "${WEBVIEW2_ROOT}" CACHE PATH "WebView2 NuGet packages root directory" FORCE)
endif()

# 2. Fetch JUCE 8
FetchContent_Declare(
    JUCE
    GIT_REPOSITORY https://github.com/juce-framework/JUCE.git
    GIT_TAG        8.0.12
    GIT_SHALLOW    TRUE
)

# 3. Fetch Celemony official ARA2 SDK (with required submodules)
FetchContent_Declare(
    ARA_SDK
    GIT_REPOSITORY https://github.com/Celemony/ARA_SDK.git
    GIT_TAG        releases/2.2.0
    GIT_SHALLOW    TRUE
    GIT_SUBMODULES_RECURSE TRUE
)

FetchContent_MakeAvailable(JUCE ARA_SDK)

# 4. Register ARA SDK with JUCE
juce_set_ara_sdk_path("${ara_sdk_SOURCE_DIR}")

# 5. Locate pre-packaged React UI bundle (created by build-windows.bat from ../dist)
set(WEBUI_ZIP "${CMAKE_CURRENT_SOURCE_DIR}/Resources/webui.zip")
if(NOT EXISTS "${WEBUI_ZIP}")
    message(FATAL_ERROR
        "Missing ${WEBUI_ZIP}.\n"
        "Run build-windows.bat (or run 'npm run build' in repo root and zip 'dist/' into plugin-vst3-ara/Resources/webui.zip)."
    )
endif()

juce_add_binary_data(MelodyneWebUIData
    NAMESPACE MelodyneWebUI
    HEADER_NAME MelodyneWebUIData.h
    SOURCES
        "${WEBUI_ZIP}"
)

# 6. Define VST3 (with ARA2) + Standalone (and AU on macOS)
set(PLUGIN_FORMATS VST3 Standalone)
if(APPLE)
    list(APPEND PLUGIN_FORMATS AU)
endif()

juce_add_plugin(Melodyne5Editor
    COMPANY_NAME                "Melodyne Studio"
    BUNDLE_ID                   "com.melodynedsplab.melodyne5editor"
    IS_SYNTH                    FALSE
    NEEDS_MIDI_INPUT            FALSE
    NEEDS_MIDI_OUTPUT           FALSE
    IS_MIDI_EFFECT              FALSE
    EDITOR_WANTS_KEYBOARD_FOCUS TRUE
    COPY_PLUGIN_AFTER_BUILD     FALSE
    PLUGIN_MANUFACTURER_CODE    MldS
    PLUGIN_CODE                 Mld5
    IS_ARA_EFFECT               TRUE
    NEEDS_WEBVIEW2              TRUE
    FORMATS                     ${PLUGIN_FORMATS}
    PRODUCT_NAME                "Melodyne 5 Editor"
    VST3_CATEGORIES             "Fx" "Pitch Shift" "Restoration"
)

juce_generate_juce_header(Melodyne5Editor)

target_sources(Melodyne5Editor
    PRIVATE
        Source/ARADocumentController.h
        Source/ARADocumentController.cpp
        Source/PluginProcessor.h
        Source/PluginProcessor.cpp
        Source/PluginEditor.h
        Source/PluginEditor.cpp
)

target_compile_definitions(Melodyne5Editor
    PUBLIC
        JUCE_WEB_BROWSER=1
        JUCE_USE_WIN_WEBVIEW2_WITH_STATIC_LINKING=1
        JUCE_USE_CURL=0
        JUCE_VST3_CAN_REPLACE_VST2=0
        JUCE_DISPLAY_SPLASH_SCREEN=0
        JUCE_REPORT_APP_USAGE=0
)

target_link_libraries(Melodyne5Editor
    PRIVATE
        MelodyneWebUIData
        juce::juce_audio_utils
        juce::juce_audio_formats
        juce::juce_audio_plugin_client
        juce::juce_gui_extra
    PUBLIC
        juce::juce_recommended_config_flags
        juce::juce_recommended_lto_flags
        juce::juce_recommended_warning_flags
)
