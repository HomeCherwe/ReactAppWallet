import { Toaster } from 'react-hot-toast'

/**
 * The site's messages: one place for every page, above any window (they used to be drawn inside the
 * transactions block, under the windows). Dark glass like the iPhone app's.
 */
export default function AppToaster() {
  return (
    <Toaster
      position="top-right"
      containerStyle={{ zIndex: 5000, top: 'calc(var(--safe-top, 0px) + 16px)' }}
      toastOptions={{
        style: {
          maxWidth: 440,
          padding: '12px 14px',
          borderRadius: 20,
          border: '1px solid rgba(255, 255, 255, 0.14)',
          background: 'rgba(22, 22, 26, 0.92)',
          backdropFilter: 'blur(18px)',
          WebkitBackdropFilter: 'blur(18px)',
          boxShadow: '0 8px 18px rgba(0, 0, 0, 0.35)',
          color: '#fff',
          fontSize: 14,
          fontWeight: 600,
        },
        success: { iconTheme: { primary: '#22C55E', secondary: '#16161A' } },
        error: { iconTheme: { primary: '#FF5A5F', secondary: '#16161A' } },
      }}
    />
  )
}
