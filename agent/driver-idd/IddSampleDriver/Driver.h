#pragma once

#define NOMINMAX
#include <windows.h>
#include <bugcodes.h>
#include <wudfwdm.h>
#include <wdf.h>
#include <iddcx.h>

#include <dxgi1_5.h>
#include <d3d11_2.h>
#include <avrt.h>
#include <wrl.h>

#include <memory>
#include <vector>

#include "Trace.h"

namespace Microsoft
{
    namespace WRL
    {
        namespace Wrappers
        {
            // Adds a wrapper for thread handles to the existing set of WRL handle wrapper classes
            typedef HandleT<HandleTraits::HANDLENullTraits> Thread;
        }
    }
}

namespace Microsoft
{
    namespace IndirectDisp
    {
        /// <summary>
        /// Manages the creation and lifetime of a Direct3D render device.
        /// </summary>
        struct IndirectSampleMonitor
        {
            static constexpr size_t szEdidBlock = 128;
            static constexpr size_t szModeList = 3;

            const BYTE pEdidBlock[szEdidBlock];
            const struct SampleMonitorMode {
                DWORD Width;
                DWORD Height;
                DWORD VSync;
            } pModeList[szModeList];
            const DWORD ulPreferredModeIdx;
        };

        /// <summary>
        /// Manages the creation and lifetime of a Direct3D render device.
        /// </summary>
        struct Direct3DDevice
        {
            Direct3DDevice(LUID AdapterLuid);
            Direct3DDevice();
            HRESULT Init();

            LUID AdapterLuid;
            Microsoft::WRL::ComPtr<IDXGIFactory5> DxgiFactory;
            Microsoft::WRL::ComPtr<IDXGIAdapter1> Adapter;
            Microsoft::WRL::ComPtr<ID3D11Device> Device;
            Microsoft::WRL::ComPtr<ID3D11DeviceContext> DeviceContext;
        };

        /// <summary>
        /// Header fixo no início da seção de memória compartilhada "Global\\DelirioIddFrame" —
        /// layout exato que agent/screencapture_idd_windows.go (Go) precisa espelhar. Seguido
        /// na mesma seção por Width*Height*4 bytes BGRA empacotados (PitchBytes == Width*4,
        /// nunca o RowPitch da textura D3D11 original, que pode ter padding).
        /// </summary>
        struct IddFrameHeader
        {
            UINT32 Magic;       // 'DIDD' (0x44444944) — identifica a seção como válida
            UINT32 Version;     // 1 — bump se o layout mudar
            UINT32 Width;
            UINT32 Height;
            UINT32 PitchBytes;
            UINT32 Reserved;    // alinhamento, livre pra uso futuro
            UINT64 FrameSeq;    // incrementado a cada frame novo escrito
        };
        static constexpr UINT32 IDD_FRAME_MAGIC = 0x44444944;
        static constexpr UINT32 IDD_FRAME_VERSION = 1;
        // Teto de resolução suportada pela seção (4K) — width/height reais reportados no header
        // podem ser menores; o agent Go lê só Width*Height*4 bytes reais do payload.
        static constexpr UINT32 IDD_FRAME_MAX_WIDTH = 3840;
        static constexpr UINT32 IDD_FRAME_MAX_HEIGHT = 2160;

        /// <summary>
        /// Manages a thread that consumes buffers from an indirect display swap-chain object.
        /// </summary>
        class SwapChainProcessor
        {
        public:
            SwapChainProcessor(IDDCX_SWAPCHAIN hSwapChain, std::shared_ptr<Direct3DDevice> Device, HANDLE NewFrameEvent);
            ~SwapChainProcessor();

        private:
            static DWORD CALLBACK RunThread(LPVOID Argument);

            void Run();
            void RunCore();

            IDDCX_SWAPCHAIN m_hSwapChain;
            std::shared_ptr<Direct3DDevice> m_Device;
            HANDLE m_hAvailableBufferEvent;
            Microsoft::WRL::Wrappers::Thread m_hThread;
            Microsoft::WRL::Wrappers::Event m_hTerminateEvent;

            // IPC pro agent Go consumir o frame (prototipo Delirio Manager, 09/12/2026):
            // seção de memória compartilhada + mutex (protege o buffer durante a cópia) +
            // evento (avisa o consumidor que tem frame novo). Nomes fixos "Global\\..." pra
            // ficarem visíveis entre sessões diferentes (driver roda dentro do WUDFHost,
            // Session 0; o agent Go consumidor pode estar em outra sessão).
            HANDLE m_hFrameMapping = nullptr;
            HANDLE m_hFrameMutex = nullptr;
            HANDLE m_hFrameReadyEvent = nullptr;
            void* m_pFrameView = nullptr;
            // true = nome ja tinha dono (outro monitor deste driver ou terceiro):
            // este processor nunca publica, nem retenta a cada frame.
            bool m_FrameIpcDisabled = false;
            bool InitFrameIpc(UINT Width, UINT Height);
            void ShutdownFrameIpc();
        };

        /// <summary>
        /// Provides a sample implementation of an indirect display driver.
        /// </summary>
        class IndirectDeviceContext
        {
        public:
            IndirectDeviceContext(_In_ WDFDEVICE WdfDevice);
            virtual ~IndirectDeviceContext();

            void InitAdapter();
            void FinishInit(UINT ConnectorIndex);

        protected:
            WDFDEVICE m_WdfDevice;
            IDDCX_ADAPTER m_Adapter;
        };

        class IndirectMonitorContext
        {
        public:
            IndirectMonitorContext(_In_ IDDCX_MONITOR Monitor);
            virtual ~IndirectMonitorContext();

            void AssignSwapChain(IDDCX_SWAPCHAIN SwapChain, LUID RenderAdapter, HANDLE NewFrameEvent);
            void UnassignSwapChain();

        private:
            IDDCX_MONITOR m_Monitor;
            std::unique_ptr<SwapChainProcessor> m_ProcessingThread;
        } ;
    }
}
