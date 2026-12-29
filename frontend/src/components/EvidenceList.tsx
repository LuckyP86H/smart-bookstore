import { VERDICT_LABELS } from '../lib/evidence';
import type { Evidence } from '../lib/evidence';
import './EvidenceList.css';

/** Which details of two records agree, and how closely. */
function EvidenceList({ evidence }: { evidence: Evidence[] }) {
  return (
    <dl className="evidence">
      {VERDICT_LABELS.map(([verdict, label]) => {
        const fields = evidence.filter((e) => e.verdict === verdict);
        if (fields.length === 0) return null;
        return (
          <div key={verdict} className={`evidence-${verdict}`}>
            <dt>{label}</dt>
            {fields.map((e) => (
              <dd key={e.field}>
                {e.field}
                {verdict !== 'missing' && <span> {e.band}</span>}
              </dd>
            ))}
          </div>
        );
      })}
    </dl>
  );
}

export default EvidenceList;
