// Spec §7.3 — wrap the app root and each major route.
import { Component } from 'react';

export class ErrorBoundary extends Component {
  state = { error: null };

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    // Report to the logging service (never render the stack).
    this.props.onReport?.({
      message: error.message,
      requestId: error.requestId,
      componentStack: info.componentStack,
    });
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div role="alert" className="error-fallback">
        <h2>Something went wrong.</h2>
        <p>Please reload the page. If this keeps happening, contact support.</p>
        {error.requestId && <p className="error-reference">Reference: {error.requestId}</p>}
        <button type="button" onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    );
  }
}
