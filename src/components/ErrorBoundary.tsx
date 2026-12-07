import React from 'react';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(err: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      message: err instanceof Error ? err.message : 'Unexpected rendering error',
    };
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div className="min-h-screen w-full flex items-center justify-center bg-[#0E1621] text-[#F5F7FA] p-6">
        <div className="w-full max-w-sm rounded-3xl bg-[#17212B] border border-white/10 p-6 text-center shadow-2xl">
          <img
            src="/logo.png"
            alt="OutPostChat"
            className="w-14 h-14 rounded-2xl mx-auto mb-3 object-cover"
          />
          <h1 className="text-lg font-bold mb-1">Something went wrong</h1>
          <p className="text-xs text-[#7F91A4] mb-4 break-words">
            {this.state.message || 'Please reload the page to recover your session.'}
          </p>
          <div className="flex flex-col gap-2">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="w-full py-2.5 rounded-xl bg-[#4EA4F6] text-white text-xs font-semibold cursor-pointer"
            >
              Reload OutPostChat
            </button>
            <button
              type="button"
              onClick={() => {
                try {
                  window.localStorage.clear();
                } catch {
                  // Ignore
                }
                window.location.href = '/';
              }}
              className="w-full py-2 rounded-xl bg-[#242F3D] text-[#7F91A4] text-xs font-medium cursor-pointer"
            >
              Reset Local State &amp; Reload
            </button>
          </div>
        </div>
      </div>
    );
  }
}
