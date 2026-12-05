/** Festival-stage background: glows, sweeping light beams, a perspective floor grid. */
export function StageBackdrop() {
  return (
    <div className="stage-bg" aria-hidden="true">
      <div className="stage-bg__glow stage-bg__glow--p1" />
      <div className="stage-bg__glow stage-bg__glow--p2" />
      <div className="stage-bg__beam stage-bg__beam--a" />
      <div className="stage-bg__beam stage-bg__beam--b" />
      <div className="stage-bg__floor" />
      <div className="stage-bg__grain" />
    </div>
  );
}
