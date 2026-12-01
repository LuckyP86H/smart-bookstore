import { useState } from 'react';
import type { createMerchantClient } from '../api/client';
import { Genre, type CopyrightQuestion, type IdentityCandidate } from '../gen/bookstore_pb';
import './AddBookForm.css';

// Assisted entry (P4 PR 5, plan §3.5): the add-book form is one of
// the three places Path B runs. When the merchant leaves the ISBN
// blank, the form asks for ranked candidates in ONE round trip
// (SuggestIdentityCandidates, listing_id 0 = preview, nothing
// written yet). The merchant's pick is simultaneously the review and
// a labelled example: after AddBook, the pick is written through
// AssertIdentity — the SAME write path the review screen uses.
// Picking a candidate recovers the omitted ISBN into the listing's
// canonical facet only; the stored ISBN / upsert key is untouched
// (the form submits exactly the ISBN the merchant typed: blank).
//
// Flow (b) (plan §16.4 item 6): when two or more candidates remain, the
// Worker returns the one copyright-page question that best splits them
// ("Which edition statement is printed…?"). Each answer re-runs the same
// preview with the answers so far, so the list narrows on the server
// (one picker, worker/src/identity/shortlist.ts). "Not printed / can't
// tell" narrows nothing. The merchant still picks; nothing is linked by
// an answer alone.

interface Answer {
  field: string;
  valueKey: string;
  label: string;
}

type MerchantClient = ReturnType<typeof createMerchantClient>;

interface AddBookFormProps {
  client: MerchantClient;
  onDone: () => void;
}

function AddBookForm({ client, onDone }: AddBookFormProps) {
  const [isbn, setIsbn] = useState('');
  const [title, setTitle] = useState('');
  const [author, setAuthor] = useState('');
  const [publisher, setPublisher] = useState('');
  const [publicationYear, setPublicationYear] = useState('');
  const [pageCount, setPageCount] = useState('');
  const [language, setLanguage] = useState('en');
  const [genre, setGenre] = useState<Genre>(Genre.FICTION);
  const [description, setDescription] = useState('');
  const [price, setPrice] = useState('');
  const [stockQuantity, setStockQuantity] = useState('1');
  const [candidates, setCandidates] = useState<IdentityCandidate[] | null>(null);
  const [question, setQuestion] = useState<CopyrightQuestion | null>(null);
  const [answers, setAnswers] = useState<Answer[]>([]);
  const [pathbEnabled, setPathbEnabled] = useState(true);
  const [pickedEditionId, setPickedEditionId] = useState<string>('');
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The listing created by a partially-failed submit: when AddBook
  // succeeded but AssertIdentity failed, a retry must assert against
  // THIS listing instead of calling AddBook again (which would
  // create a duplicate listing for the same book).
  const [createdBookId, setCreatedBookId] = useState<bigint | null>(null);
  // Visible note shown when an edit discards a pending partial
  // creation (see discardPendingIfEdited below).
  const [pendingNote, setPendingNote] = useState<string | null>(null);

  // Candidates were ranked for the title/author as typed at lookup
  // time; editing either afterwards makes the panel stale, so it is
  // cleared (and the pick with it) rather than letting the merchant
  // assert a candidate ranked for a different book.
  //
  // Polish round (Lily round 2): the same edit must ALSO discard a
  // pending partial creation. Previously editing after a failed
  // AssertIdentity cleared the candidate pick but kept
  // createdBookId, so a resubmit skipped AddBook, showed "Added",
  // and silently dropped the edited title/author (the listing kept
  // the old values). Discarding createdBookId here means the
  // resubmit creates the book fresh with the edited values; a retry
  // WITHOUT edits still reuses the created listing id, as before.
  const discardPendingIfEdited = () => {
    if (createdBookId !== null) {
      setCreatedBookId(null);
      setPendingNote(
        'The pending add from the earlier partially-failed submit was discarded because the title/author changed — submitting will create the book fresh with the edited title/author.',
      );
    }
  };
  const clearCandidates = () => {
    setCandidates(null);
    setQuestion(null);
    setAnswers([]);
  };
  const editTitle = (value: string) => {
    setTitle(value);
    clearCandidates();
    setPickedEditionId('');
    discardPendingIfEdited();
  };
  const editAuthor = (value: string) => {
    setAuthor(value);
    clearCandidates();
    setPickedEditionId('');
    discardPendingIfEdited();
  };

  const findCandidates = async (given: Answer[] = []) => {
    setBusy(true);
    setError(null);
    try {
      const response = await client.suggestIdentityCandidates({
        listingId: 0n,
        title,
        author,
        publisher,
        publicationYear: Number(publicationYear) || 0,
        pageCount: Number(pageCount) || 0,
        language,
        isbn13: '',
        answers: given.map(({ field, valueKey }) => ({ field, valueKey })),
      });
      setPathbEnabled(response.enabled);
      setCandidates(response.candidates);
      setQuestion(response.question ?? null);
      setAnswers(given);
      setPickedEditionId('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Candidate lookup failed');
    } finally {
      setBusy(false);
    }
  };

  const answer = (q: CopyrightQuestion, valueKey: string, label: string) =>
    findCandidates([...answers, { field: q.field, valueKey, label }]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      // PR 6 follow-up (the parked PR 5 reviewer observation, folded
      // in): the form now has a genre picker and a description field,
      // so a merchant-added book carries the merchant's OWN genre and
      // words instead of a hardcoded Genre.FICTION and an empty
      // description. The cover still submits empty: a cover URL the
      // form didn't source itself has the §4.6 persistence question,
      // and AddBook's behaviour is unchanged either way — only the
      // form's inputs changed.
      let bookId = createdBookId ?? 0n;
      if (bookId === 0n) {
        const added = await client.addBook({
          isbn,
          title,
          author,
          genre,
          publisher,
          publicationYear: Number(publicationYear) || 0,
          pageCount: Number(pageCount) || 0,
          language,
          coverImageUrl: '',
          description,
          price: Number(price) || 0,
          stockQuantity: Number(stockQuantity) || 0,
        });
        bookId = added.book?.id ?? 0n;
        // Record the creation BEFORE asserting: if the assert below
        // throws, the retry path reuses this id (see createdBookId).
        if (bookId !== 0n) setCreatedBookId(bookId);
      }
      if (pickedEditionId !== '' && bookId !== 0n) {
        const asserted = await client.assertIdentity({
          listingId: bookId,
          candidateKind: 'ref_edition',
          candidateId: BigInt(pickedEditionId),
          relation: 'same',
          level: 'edition',
          reason: 'assisted entry pick',
        });
        setMessage(
          asserted.recoveredIsbn13
            ? `Added and linked. ISBN ${asserted.recoveredIsbn13} recovered into the listing's canonical facet (the stored ISBN stays as typed).`
            : 'Added and linked to the picked candidate.',
        );
      } else {
        setMessage('Added. It rests as its own work until evidence or a reviewer links it.');
      }
      setCreatedBookId(null);
      clearCandidates();
      setPendingNote(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Add book failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="add-book-form">
      <h2>Add a book</h2>
      {error && <p className="error">{error}</p>}
      {pendingNote && <p className="add-book-note">{pendingNote}</p>}
      {message && (
        <p className="add-book-message">
          {message} <button onClick={onDone}>Back to books</button>
        </p>
      )}
      <label>
        ISBN (leave blank if the book has none or it is unknown)
        <input value={isbn} onChange={(e) => setIsbn(e.target.value)} />
      </label>
      <label>
        Title
        <input value={title} onChange={(e) => editTitle(e.target.value)} required />
      </label>
      <label>
        Author
        <input value={author} onChange={(e) => editAuthor(e.target.value)} required />
      </label>
      <label>
        Publisher
        <input value={publisher} onChange={(e) => setPublisher(e.target.value)} />
      </label>
      <label>
        Genre
        <select value={genre} onChange={(e) => setGenre(Number(e.target.value) as Genre)}>
          <option value={Genre.FICTION}>Fiction</option>
          <option value={Genre.NON_FICTION}>Non-Fiction</option>
          <option value={Genre.SCIENCE}>Science</option>
          <option value={Genre.HISTORY}>History</option>
          <option value={Genre.BIOGRAPHY}>Biography</option>
          <option value={Genre.MYSTERY}>Mystery</option>
          <option value={Genre.ROMANCE}>Romance</option>
          <option value={Genre.FANTASY}>Fantasy</option>
          <option value={Genre.SCIENCE_FICTION}>Science Fiction</option>
          <option value={Genre.THRILLER}>Thriller</option>
          <option value={Genre.HORROR}>Horror</option>
          <option value={Genre.SELF_HELP}>Self Help</option>
          <option value={Genre.BUSINESS}>Business</option>
          <option value={Genre.TECHNOLOGY}>Technology</option>
          <option value={Genre.CHILDREN}>Children</option>
        </select>
      </label>
      <label>
        Description
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={3}
        />
      </label>
      <label>
        Publication year
        <input
          value={publicationYear}
          onChange={(e) => setPublicationYear(e.target.value)}
          inputMode="numeric"
        />
      </label>
      <label>
        Page count
        <input value={pageCount} onChange={(e) => setPageCount(e.target.value)} inputMode="numeric" />
      </label>
      <label>
        Language
        <input value={language} onChange={(e) => setLanguage(e.target.value)} />
      </label>
      <label>
        Price
        <input value={price} onChange={(e) => setPrice(e.target.value)} inputMode="decimal" />
      </label>
      <label>
        Stock quantity
        <input
          value={stockQuantity}
          onChange={(e) => setStockQuantity(e.target.value)}
          inputMode="numeric"
        />
      </label>

      {isbn.trim() === '' && candidates === null && (
        <button type="button" onClick={() => findCandidates()} disabled={busy || title === ''}>
          {busy ? 'Looking…' : 'Is it one of these? — find candidates'}
        </button>
      )}

      {candidates !== null && (
        <fieldset className="candidate-panel">
          <legend>Is it one of these?</legend>
          {!pathbEnabled && (
            <p>Identity suggestions are currently disabled; the book will rest as its own work.</p>
          )}
          {pathbEnabled && candidates.length === 0 && (
            <p>No candidates found. The book will rest as its own work.</p>
          )}
          {answers.length > 0 && (
            <p className="flowb-answers">
              Narrowed by:{' '}
              {answers.map((a) => a.label).join(' · ')}{' '}
              <button type="button" onClick={() => findCandidates()} disabled={busy}>
                Start over
              </button>
            </p>
          )}
          {pathbEnabled && question && (
            <div className="flowb-question" role="group" aria-label="Narrow the candidates">
              <p>
                <strong>Check the copyright page:</strong> {question.questionEn}
                {question.questionZh !== question.questionEn && (
                  <>
                    <br />
                    <span lang="zh">{question.questionZh}</span>
                  </>
                )}
              </p>
              <div className="flowb-options">
                {question.options.map((o) => (
                  <button
                    key={o.valueKey}
                    type="button"
                    disabled={busy}
                    onClick={() => answer(question, o.valueKey, o.en)}
                  >
                    {o.en}
                    {o.zh !== o.en && <span lang="zh"> · {o.zh}</span>}
                  </button>
                ))}
                <button
                  type="button"
                  className="flowb-cant-tell"
                  disabled={busy}
                  onClick={() => answer(question, '', `${question.field.replace(/_/g, ' ')}: can't tell`)}
                >
                  Not printed / can't tell
                </button>
              </div>
            </div>
          )}
          <label className="candidate-option">
            <input
              type="radio"
              name="candidate"
              checked={pickedEditionId === ''}
              onChange={() => setPickedEditionId('')}
            />
            None of these — a new / separate work
          </label>
          {candidates.map((c) => (
            <label key={c.editionId.toString()} className="candidate-option">
              <input
                type="radio"
                name="candidate"
                checked={pickedEditionId === c.editionId.toString()}
                onChange={() => setPickedEditionId(c.editionId.toString())}
                disabled={c.outcome !== 'proposed'}
              />
              <span>
                <strong>{c.workTitle || c.editionTitle}</strong>
                {c.authorDisplay && <> · {c.authorDisplay}</>}
                {c.isbn13 && <> · ISBN {c.isbn13}</>}
                {' · '}score {c.score.toFixed(2)}
                {c.outcome === 'rejected' && <> · cannot be proposed ({c.rejectReason})</>}
                <br />
                <small>
                  title {c.titleBand} · author {c.authorBand} · year {c.yearBand} · publisher{' '}
                  {c.publisherBand} · language {c.languageBand} · pages {c.pagesBand}
                  {c.workVeto.length > 0 && <> · veto: {c.workVeto.join(', ')}</>}
                </small>
              </span>
            </label>
          ))}
        </fieldset>
      )}

      <button type="button" onClick={submit} disabled={busy || title === '' || author === ''}>
        {busy ? 'Adding…' : 'Add book'}
      </button>
    </div>
  );
}

export default AddBookForm;
