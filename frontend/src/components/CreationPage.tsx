import { useCallback, useEffect, useState } from 'react';
import { Code, ConnectError } from '@connectrpc/connect';
import type { createCustomerClient } from '../api/client';
import type { Creation } from '../gen/bookstore_pb';
import { errorText } from '../lib/errors';
import { capital, kindLabel, plural } from '../lib/format';
import Link from './Link';
import { usePageTitle } from '../lib/usePageTitle';
import EmptyShelf from './EmptyShelf';
import { RowOfBooks } from './Spines';
import './WorkPage.css';
import './CreationPage.css';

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
}

function CreationPage({ client, creationId, username }: CreationPageProps) {
  const [creation, setCreation] = useState<Creation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [addId, setAddId] = useState('');
  const [editMessage, setEditMessage] = useState<string | null>(null);
  const [editFailed, setEditFailed] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  usePageTitle(creation?.title ?? 'Shelf');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await client.getCreation({ creationId });
        if (!cancelled) setCreation(response.creation ?? null);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ConnectError && err.code === Code.NotFound) {
          setError('There is no shelf or bundle at this address.');
        } else {
          setError(errorText(err, 'It could not be loaded.'));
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
    setEditFailed(false);
    try {
      const response = await client.updateCreationMembers({
        creationId,
        addListingIds: add,
        removeListingIds: remove,
      });
      setCreation(response.creation ?? null);
      setEditMessage(`${add.length > 0 ? 'Listing added' : 'Listing removed'}. The change was saved to the identity log.`);
      reload();
    } catch (err) {
      setEditFailed(true);
      if (err instanceof ConnectError && err.code === Code.PermissionDenied) {
        setEditMessage('Only the creator can edit this.');
      } else {
        setEditMessage(errorText(err, 'The change was not saved.'));
      }
    }
  };

  const addListing = () => {
    const trimmed = addId.trim();
    if (!/^\d+$/.test(trimmed)) {
      setEditFailed(true);
      setEditMessage('Enter the listing’s number, using digits only.');
      return;
    }
    void edit([BigInt(trimmed)], []);
    setAddId('');
  };

  const back = (
    <Link className="back-link" to={{ view: 'shelves' }}>
      Back to shelves
    </Link>
  );

  if (!creation) {
    return (
      <div className="wrap page">
        {back}
        {error ? (
          <>
            <h1>This page didn’t load</h1>
            <p className="lead" role="alert">
              {error}
            </p>
          </>
        ) : (
          <p role="status">Loading the shelf</p>
        )}
      </div>
    );
  }

  const kind = kindLabel(creation.kind);
  const canEdit = creation.createdBy === username;
  const message = editMessage && (
    <p
      className={editFailed ? 'field-error' : 'message'}
      id="edit-message"
      role={editFailed ? 'alert' : 'status'}
    >
      {editMessage}
    </p>
  );

  return (
    <article>
      <div className="niche">
        <div className="wrap creation-hero">
          <div>
            {back}
            <h1>{creation.title}</h1>
            <p className="work-author">
              {capital(kind)} by {creation.createdBy}
            </p>
            {/* The header IS the derivation (§8). */}
            <p className="derivation">{derivationHeader(creation)}</p>
          </div>
          <MemberSpines creation={creation} />
        </div>
      </div>
      <div className="board" />

      <div className="wrap columns">
        <section>
          <h2>{plural(creation.memberCount, 'listing')}</h2>
          {!editFailed && message}
          {creation.members.length === 0 ? (
            <p className="quiet">This {kind} is empty. {canEdit && 'Add a listing by its number.'}</p>
          ) : (
            <ul>
              {creation.members.map((member) => (
                <li key={member.listingId.toString()} className="member">
                  <div>
                    <h3>{member.listingTitle}</h3>
                    <p>From {member.storeName}</p>
                    <p className="quiet">
                      Listing {member.listingId.toString()}
                      {member.editionTitle && `, edition: ${member.editionTitle}`}
                    </p>
                  </div>
                  {canEdit && (
                    <button
                      type="button"
                      className="btn btn-text"
                      aria-label={`Remove ${member.listingTitle}, listing ${member.listingId}`}
                      onClick={() => edit([], [member.listingId])}
                    >
                      Remove
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
        <aside>
          {canEdit ? (
            <section className="card">
              <h2>Add a listing</h2>
              <p>Only you can edit this {kind}.</p>
              <form
                className="stack"
                noValidate
                onSubmit={(e) => {
                  e.preventDefault();
                  addListing();
                }}
              >
                <label className="field">
                  Listing number
                  <input
                    type="text"
                    inputMode="numeric"
                    placeholder="92"
                    value={addId}
                    onChange={(e) => setAddId(e.target.value)}
                    aria-invalid={editFailed}
                    aria-describedby={editMessage ? 'edit-message' : undefined}
                  />
                </label>
                {editFailed && message}
                <button type="submit" className="btn btn-go" disabled={addId.trim() === ''}>
                  Add listing
                </button>
              </form>
            </section>
          ) : (
            <p className="quiet">
              Only {creation.createdBy} can edit this {kind}.
            </p>
          )}
        </aside>
      </div>
    </article>
  );
}

/** One spine per member, up to what fits. */
function MemberSpines({ creation }: { creation: Creation }) {
  return (
    <RowOfBooks
      count={Math.min(creation.memberCount, 9)}
      seed={Number(creation.id % 1000n) * 37 + 11}
      height={[70, 22]}
      width={[38, 10]}
    />
  );
}

export function CreationsList({ client }: { client: CustomerClient }) {
  usePageTitle('Shelves and bundles');
  const [creations, setCreations] = useState<Creation[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await client.listCreations({});
        if (!cancelled) setCreations(response.creations);
      } catch (err) {
        if (!cancelled) setError(errorText(err, 'The shop could not be reached.'));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client]);

  return (
    <div className="wrap page">
      <h1>Shelves and bundles</h1>
      <p className="lead">
        Each one records the listings it was built from, who made it and when. To start one, open a book
        and save its offers.
      </p>
      {error ? (
        <EmptyShelf title="The shelves didn’t load">
          <span role="alert">{error}</span>
        </EmptyShelf>
      ) : creations === null ? (
        <p className="creations" role="status">
          Loading shelves
        </p>
      ) : creations.length === 0 ? (
        <EmptyShelf
          title="No shelves yet"
          action={
            <Link className="btn btn-go" to={{ view: 'books' }}>
              Find a book to start from
            </Link>
          }
        >
          Open any book and choose Save these offers.
        </EmptyShelf>
      ) : (
        <ul className="creations creations-grid">
          {creations.map((creation) => (
            <li key={creation.id.toString()}>
              <Link to={{ view: 'shelf', id: creation.id }}>
                <div className="niche">
                  <MemberSpines creation={creation} />
                </div>
                <div className="board" />
                <h2>{creation.title}</h2>
              </Link>
              <p className="quiet">
                {capital(kindLabel(creation.kind))} by {creation.createdBy},{' '}
                {plural(creation.memberCount, 'listing')}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default CreationPage;
