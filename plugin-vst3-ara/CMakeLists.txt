cmake_minimum_required(VERSION 3.22)
project(Melodyne5Editor VERSION 1.0.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if(MSVC)
    set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
elseif(APPLE)
    enable_language(OBJC OBJCXX)
endif()

if(CMAKE_SYSTEM_NAME STREQUAL "iOS")
    set(MELODYNE_IS_IOS TRUE)
    set(PLUGIN_FORMATS AUv3 Standalone)
    set(ENABLE_ARA FALSE)
elseif(APPLE)
    set(MELODYNE_IS_IOS FALSE)
    set(PLUGIN_FORMATS VST3 AU Standalone)
    set(ENABLE_ARA TRUE)
else()
    set(MELODYNE_IS_IOS FALSE)
    set(PLUGIN_FORMATS VST3 Standalone)
    set(ENABLE_ARA TRUE)
endif()

include(FetchContent)

# 1. Fetch JUCE 8
FetchContent_Declare(
    JUCE
    GIT_REPOSITORY https://github.com/juce-framework/JUCE.git
    GIT_TAG        8.0.12
    GIT_SHALLOW    TRUE
)

# 2. Fetch Celemony official ARA2 SDK (desktop VST3/AU only; not supported on iOS AUv3)
if(ENABLE_ARA)
    FetchContent_Declare(
        ARA_SDK
        GIT_REPOSITORY https://github.com/Celemony/ARA_SDK.git
        GIT_TAG        releases/2.2.0
        GIT_SHALLOW    TRUE
        GIT_SUBMODULES_RECURSE TRUE
    )
    FetchContent_MakeAvailable(JUCE ARA_SDK)
    juce_set_ara_sdk_path("${ara_sdk_SOURCE_DIR}")
else()
    FetchContent_MakeAvailable(JUCE)
endif()

# 3. On Windows, download Microsoft.Web.WebView2 NuGet package directly (no nuget.exe needed)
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
            STATUS DOWNLOAD_STATUS
        )
        list(GET DOWNLOAD_STATUS 0 DOWNLOAD_CODE)
        if(NOT DOWNLOAD_CODE EQUAL 0)
            message(FATAL_ERROR "Failed to download WebView2 NuGet package: ${DOWNLOAD_STATUS}")
        endif()
        file(ARCHIVE_EXTRACT INPUT "${WEBVIEW2_NUPKG}" DESTINATION "${WEBVIEW2_PKG_DIR}")
    endif()

    if(CMAKE_VS_PLATFORM_NAME STREQUAL "ARM64")
        set(WEBVIEW2_ARCH "arm64")
    elseif(CMAKE_VS_PLATFORM_NAME STREQUAL "Win32")
        set(WEBVIEW2_ARCH "x86")
    else()
        set(WEBVIEW2_ARCH "x64")
    endif()

    set(WEBVIEW2_INCLUDE_DIR "${WEBVIEW2_PKG_DIR}/build/native/include")
    set(WEBVIEW2_STATIC_LIB "${WEBVIEW2_PKG_DIR}/build/native/${WEBVIEW2_ARCH}/WebView2LoaderStatic.lib")
    if(NOT EXISTS "${WEBVIEW2_INCLUDE_DIR}/WebView2.h")
        message(FATAL_ERROR "WebView2.h was not found at ${WEBVIEW2_INCLUDE_DIR}/WebView2.h")
    endif()
    if(NOT EXISTS "${WEBVIEW2_STATIC_LIB}")
        message(FATAL_ERROR "WebView2LoaderStatic.lib was not found at ${WEBVIEW2_STATIC_LIB}")
    endif()

    set(JUCE_WEBVIEW2_PACKAGE_LOCATION "${WEBVIEW2_ROOT}" CACHE PATH "WebView2 NuGet directory" FORCE)
endif()

# 4. Locate pre-packaged React UI bundle (created from ../dist)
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
set_target_properties(MelodyneWebUIData PROPERTIES POSITION_INDEPENDENT_CODE TRUE)

set(PLUGIN_ICON_ARGS)
if(EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/Resources/icon_big.png")
    list(APPEND PLUGIN_ICON_ARGS ICON_BIG "${CMAKE_CURRENT_SOURCE_DIR}/Resources/icon_big.png")
endif()
if(EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/Resources/icon_small.png")
    list(APPEND PLUGIN_ICON_ARGS ICON_SMALL "${CMAKE_CURRENT_SOURCE_DIR}/Resources/icon_small.png")
endif()

# 5. Define plugin formats (VST3/ARA2 on Windows/macOS, AUv3 + Standalone on iOS)
# Reuse COMPANY_NAME "BravoUA" and PLUGIN_MANUFACTURER_CODE BrUA in all future plugins
# so every DAW groups them together under Developers -> BravoUA.
juce_add_plugin(Melodyne5Editor
    COMPANY_NAME                "BravoUA"
    BUNDLE_ID                   "com.bravoua.newmelodyne"
    IS_SYNTH                    FALSE
    NEEDS_MIDI_INPUT            FALSE
    NEEDS_MIDI_OUTPUT           FALSE
    IS_MIDI_EFFECT              FALSE
    EDITOR_WANTS_KEYBOARD_FOCUS TRUE
    COPY_PLUGIN_AFTER_BUILD     FALSE
    PLUGIN_MANUFACTURER_CODE    BrUA
    PLUGIN_CODE                 NMel
    IS_ARA_EFFECT               ${ENABLE_ARA}
    MICROPHONE_PERMISSION_ENABLED TRUE
    MICROPHONE_PERMISSION_TEXT  "New_Melodyne (BravoUA) needs microphone access to record audio."
    BACKGROUND_AUDIO_ENABLED    TRUE
    REQUIRES_FULL_SCREEN        FALSE
    FILE_SHARING_ENABLED        TRUE
    FORMATS                     ${PLUGIN_FORMATS}
    PRODUCT_NAME                "New_Melodyne"
    VST3_CATEGORIES             "Fx" "Pitch Shift" "Restoration"
    ${PLUGIN_ICON_ARGS}
)

juce_generate_juce_header(Melodyne5Editor)

target_sources(Melodyne5Editor
    PRIVATE
        Source/ARADocumentController.h
        Source/PluginProcessor.h
        Source/PluginProcessor.cpp
        Source/PluginEditor.h
        Source/PluginEditor.cpp
)

if(ENABLE_ARA)
    target_sources(Melodyne5Editor PRIVATE Source/ARADocumentController.cpp)
endif()

target_compile_definitions(Melodyne5Editor
    PUBLIC
        JUCE_WEB_BROWSER=1
        JUCE_USE_CURL=0
        JUCE_VST3_CAN_REPLACE_VST2=0
        JUCE_REPORT_APP_USAGE=0
)

if(MSVC)
    target_compile_definitions(Melodyne5Editor
        PUBLIC
            JUCE_USE_WIN_WEBVIEW2_WITH_STATIC_LINKING=1
    )
endif()

target_link_libraries(Melodyne5Editor
    PRIVATE
        MelodyneWebUIData
        juce::juce_audio_utils
        juce::juce_audio_formats
        juce::juce_audio_plugin_client
        juce::juce_gui_extra
    PUBLIC
        juce::juce_recommended_config_flags
        juce::juce_recommended_warning_flags
)

if(NOT MELODYNE_IS_IOS)
    target_link_libraries(Melodyne5Editor PUBLIC juce::juce_recommended_lto_flags)
endif()

if(MSVC)
    target_include_directories(Melodyne5Editor SYSTEM PUBLIC "${WEBVIEW2_INCLUDE_DIR}")
    target_link_libraries(Melodyne5Editor PUBLIC "${WEBVIEW2_STATIC_LIB}" version shlwapi)
endif()
