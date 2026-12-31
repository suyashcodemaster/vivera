import { formatInr } from '../shared/clock.ts';
import type { AdminOverviewDto } from '../shared/contract.ts';

export function OpsTotals({ overview }: { overview: AdminOverviewDto }) {
  return (
    <section class="ops-totals" aria-label="Live event totals">
      <div class="ops-stat">
        <div class="ops-stat-label">Free / Held / Check</div>
        <div class="ops-stat-val">
          {overview.free}/{overview.held}/{overview.checking}
        </div>
      </div>
      <div class="ops-stat">
        <div class="ops-stat-label">Valid Tickets</div>
        <div class="ops-stat-val">{overview.confirmed}</div>
      </div>
      <div class="ops-stat">
        <div class="ops-stat-label">Waitlist</div>
        <div class="ops-stat-val">{overview.waiting}</div>
      </div>
      <div class="ops-stat">
        <div class="ops-stat-label">Unique admissions</div>
        <div class="ops-stat-val">{overview.admitted}</div>
        {overview.reportedPassages !== undefined && (
          <small>{overview.reportedPassages} reported passages · Exits untracked</small>
        )}
      </div>
      <div class="ops-stat">
        <div class="ops-stat-label">Gross / Refunded</div>
        <div class="ops-stat-val" style="font-size:1.35rem">
          {formatInr(overview.gross)} / {formatInr(overview.refunded)}
        </div>
      </div>
      <div class="ops-stat">
        <div class="ops-stat-label">Net · Open Cases</div>
        <div class="ops-stat-val" style="font-size:1.35rem">
          {formatInr(overview.net)} · {overview.openCases}
        </div>
      </div>
    </section>
  );
}
