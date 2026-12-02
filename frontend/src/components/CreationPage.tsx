import { useCallback, useEffect, useState } from 'react';
import { Code, ConnectError } from '@connectrpc/connect';
import type { createCustomerClient } from '../api/client';
import type { Creation } from '../gen/bookstore_pb';
import './WorkPage.css';
import './synthetic-badge.css';

// A born-identified creation's page (plan §3.8 / §8, PR 6): a shelf,
// bundle, reading list or derived entry whose HEADER IS ITS
// DERIVATION — the exact listings/editions/works it was built from,
// by whom, on what date — lineage displayed, not hidden in a table.
// Membership changes only by the explicit edit controls below; every
// edit appends an identity_events receipt server-side.

type CustomerClient = ReturnType<typeof createCustomerClient>;

interface Derivation {
  kind?: string;
  title?: string;
  created_by?: string;
  created_at?: string;
  members?: {
    listing_id: string;
    edition_ref_id: string | null;
    work_ref_id: string | null;
    local_work_id: string | null;
  }[];
}

function parseDerivation(creation: Creation): Derivation {
  try {
    return JSON.parse(creation.derivationJson) as Derivation;
  } catch {
    return {};
  }
}

/** The §8 header sentence, built from the recorded derivation. */
function derivationHeader(creation: Creation): string {
  const derivation = parseDerivation(creation);
  const members = derivation.members ?? [];
  const editionIds = new Set(
    members.map((m) => m.edition_ref_id).filter((x) => x !== null),
  );
  const workIds = new Set(
    members
      .map((m) => m.work_ref_id ?? m.local_work_id)
      .filter((x) => x !== null && x !== undefined),
  );
  const when = derivation.created_at
    ? new Date(derivation.created_at).toLocaleDateString('en-CA')
    : creation.createdAt
      ? new Date(creation.createdAt).toLocaleDateString('en-CA')
      : '';
  const what =
    workIds.size === 1 && editionIds.size > 0
      ? `these ${editionIds.size} edition${editionIds.size === 1 ? '' : 's'} of this work`
      : `these ${members.length} listing${members.length === 1 ? '' : 's'}` +
        (workIds.size > 1 ? ` across ${workIds.size} works` : '');
  return `Built from ${what}, by ${derivation.created_by ?? creation.createdBy}${when ? `, on ${when}` : ''}.`;
}

interface CreationPageProps {
  client: CustomerClient;
  creationId: bigint;
  /** The signed-in user; only the creator may edit (the server enforces it). */
  username: string;
  onBack: () => void;
}

function CreationPage({ client, creationId, username, onBack }: CreationPageProps) {
  const [creation, setCreation] = useState<Creation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [addId, setAddId] = useState('');
  const [editMessage, setEditMessage] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await client.getCreation({ creationId });
        if (!cancelled) setCreation(response.creation ?? null);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ConnectError && err.code === Code.NotFound) {
          setError('This creation does not exist.');
        } else {
          setError(err instanceof Error ? err.message : 'Failed to load the creation');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, creationId, reloadTick]);

  const reload = useCallback(() => setReloadTick((t) => t + 1), []);

  const edit = async (add: bigint[], remove: bigint[]) => {
    setEditMessage(null);
    try {
      const response = await client.updateCreationMembers({
        creationId,
        addListingIds: add,
        removeListingIds: remove,
      });
      setCreation(response.creation ?? null);
      setEditMessage('Membership updated — the edit was appended to the identity log.');
      reload();
    } catch (err) {
      if (err instanceof ConnectError && err.code === Code.PermissionDenied) {
        setEditMessage('Only the creator can edit this.');
      } else {
        setEditMessage(err instanceof Error ? err.message : 'Edit failed');
      }
    }
  };

  return (
    <div className="work-page">
      <button className="work-back" onClick={onBack}>
        ← Back
      </button>
      {error && <p className="error">{error}</p>}
      {!creation && !error && <p>Loading…</p>}
      {creation && (
        <>
          <h2 className="work-title">{creation.title}</h2>
          <p className="work-author">
            {creation.kind.replace('_', ' ')} · created by {creation.createdBy}
          </p>
          {/* The header IS the derivation (§8). */}
          <p className="work-derivation-header">{derivationHeader(creation)}</p>

          <h3>Members ({creation.memberCount})</h3>
          {creation.members.length === 0 ? (
            <p className="work-empty">No members yet — add a listing below.</p>
          ) : (
            <ul className="work-offers">
              {creation.members.map((member) => (
                <li key={member.listingId.toString()} className="work-offer">
                  <span className="work-offer-store">{member.listingTitle}</span>
                  <span>via {member.storeName}</span>
                  {member.editionTitle && (
                    <span>
                      edition “{member.editionTitle}”
                    </span>
                  )}
                  <span>listing {member.listingId.toString()}</span>
                  {creation.createdBy === username && (
                    <button
                      className="work-offer-buy"
                      onClick={() => edit([], [member.listingId])}
                    >
                      Remove
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}

          {creation.createdBy !== username ? (
            <p className="work-empty">Only {creation.createdBy} can edit this {creation.kind.replace('_', ' ')}.</p>
          ) : (
          <div className="work-create-row">
            <input
              type="text"
              inputMode="numeric"
              placeholder="Listing id to add"
              value={addId}
              onChange={(e) => setAddId(e.target.value)}
            />
            <button
              onClick={() => {
                const trimmed = addId.trim();
                if (trimmed === '') return;
                if (!/^\d+$/.test(trimmed)) {
                  setEditMessage('Enter a numeric listing id.');
                  return;
                }
                void edit([BigInt(trimmed)], []);
                setAddId('');
              }}
              disabled={addId.trim() === ''}
            >
              Add listing
            </button>
          </div>
          )}
          {editMessage && <p className="work-buy-message">{editMessage}</p>}
        </>
      )}
    </div>
  );
}

export function CreationsList({
  client,
  onOpen,
}: {
  client: CustomerClient;
  onOpen: (creationId: bigint) => void;
}) {
  const [creations, setCreations] = useState<Creation[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await client.listCreations({});
        if (!cancelled) setCreations(response.creations);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load shelves');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client]);

  return (
    <div className="work-page">
      <h2>Shelves &amp; bundles</h2>
      <p className="work-empty">
        Born-identified creations (§3.8): each one&apos;s page header is the derivation it
        was built from.
      </p>
      {error && <p className="error">{error}</p>}
      {creations.length === 0 && !error && (
        <p className="work-empty">None yet — create one from any work page&apos;s offers.</p>
      )}
      <ul className="work-offers">
        {creations.map((creation) => (
          <li key={creation.id.toString()} className="work-offer">
            <button
              type="button"
              className="book-title-button"
              onClick={() => onOpen(creation.id)}
            >
              {creation.title}
            </button>
            <span>
              {creation.kind.replace('_', ' ')} · {creation.memberCount} member
              {creation.memberCount === 1 ? '' : 's'} · by {creation.createdBy}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default CreationPage;
