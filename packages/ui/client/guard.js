// A view with unsaved work registers a function that says so; the router asks before it leaves the view.
let guard = null;
export const setLeaveGuard = (fn) => {
  guard = fn;
};
export const hasUnsaved = () => Boolean(guard?.());
