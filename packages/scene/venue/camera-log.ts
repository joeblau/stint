import type { CameraIssue, Point } from './road';

export class CameraLog {
  private readonly enabled =
    typeof location !== 'undefined' && new URLSearchParams(location.search).get('cameraLog') === '1';
  readonly counts = {
    checked: 0,
    corrected: 0,
    inside: 0,
    exempt: 0,
    issues: {} as Partial<Record<CameraIssue, number>>,
  };
  record(
    circuit: string,
    view: string,
    station: number,
    eye: Point,
    issue?: CameraIssue,
    inside = false,
    exempt = false,
  ) {
    const c = this.counts;
    c.checked++;
    if (exempt) c.exempt++;
    if (inside) c.inside++;
    if (issue) {
      if (!inside) c.corrected++;
      c.issues[issue] = (c.issues[issue] ?? 0) + 1;
      if (this.enabled)
        console.info('Stint camera', { circuit, view, station, issue, inside, eye: [eye.x, eye.y, eye.z] });
    }
    if (this.enabled && c.checked % 600 === 0)
      console.info('Stint camera summary', { ...c, issues: { ...c.issues } });
  }
}
