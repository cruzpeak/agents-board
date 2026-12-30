/**
 * What a page shows in the poller's place when its stamp could not be read while it rendered (the read ran over its bound or failed):
 * the page itself is drawn without a poller and says what the poller says when it stops. A reload tries again.
 */
export function LiveUnavailable() {
  return <p className="ao-live ao-live-stopped">Live updates stopped. Reload the page to see changes.</p>
}
