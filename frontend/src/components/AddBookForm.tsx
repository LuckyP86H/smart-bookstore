import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { createMerchantClient } from '../api/client';
import { Genre, type CopyrightQuestion, type IdentityCandidate } from '../gen/bookstore_pb';
import { errorText } from '../lib/errors';
import { toEvidence, plainWords, vetoText } from '../lib/evidence';
import { coverForIsbn, coverUrl } from '../lib/covers';
import { GENRES } from '../lib/genres';
import { validateListingFields } from '../lib/listing';
import { usePageTitle } from '../lib/usePageTitle';
import EvidenceList from './EvidenceList';
import CoverPicker from './CoverPicker';
import { Cover } from './Jacket';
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

type Field = 'title' | 'author' | 'publicationYear' | 'pageCount' | 'price' | 'stockQuantity';

type MerchantClient = ReturnType<typeof createMerchantClient>;

interface AddBookFormProps {
  client: MerchantClient;
  onDone: () => void;
}

function AddBookForm({ client, onDone }: AddBookFormProps) {
  usePageTitle('Add a book');
  const form = useRef<HTMLFormElement>(null);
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
  const [cover, setCover] = useState('');
  const isbnNow = useRef('');
  // A cover the merchant picked themselves (the drawn jacket included)
  // is not overridden by the unasked ISBN fill on a later blur.
  const coverChosen = useRef(false);
  // Bumped when a submit starts, so a cover fill still in flight then
  // cannot land afterwards and show a cover the listing was not saved
  // with. A later blur fills again if the submit did not create it.
  const coverFillGeneration = useRef(0);
  const [candidates, setCandidates] = useState<IdentityCandidate[] | null>(null);
  const [question, setQuestion] = useState<CopyrightQuestion | null>(null);
  const [answers, setAnswers] = useState<Answer[]>([]);
  const [pathbEnabled, setPathbEnabled] = useState(true);
  const [pickedEditionId, setPickedEditionId] = useState<string>('');
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<Field, string>>>({});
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
        'The earlier attempt added a listing but did not link it. You have changed the title or author since, so Add book will create a new listing with your changes.',
      );
    }
  };
  /** The ISBN names one edition, so its cover can be filled in unasked. */
  const fillCover = async () => {
    const asked = isbn;
    const generation = coverFillGeneration.current;
    if (cover !== '' || coverChosen.current || createdBookId !== null) return;
    const id = await coverForIsbn(asked).catch(() => null);
    if (
      id !== null &&
      isbnNow.current === asked &&
      generation === coverFillGeneration.current &&
      !coverChosen.current
    ) {
      setCover((chosen) => chosen || coverUrl(id));
    }
  };
  const editIsbn = (value: string) => {
    setIsbn(value);
    isbnNow.current = value;
    if (createdBookId === null) {
      setCover('');
      coverChosen.current = false;
    }
  };
  const chooseCover = (url: string) => {
    coverChosen.current = true;
    setCover(url);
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
      setError(errorText(err, 'The lookup failed.'));
    } finally {
      setBusy(false);
    }
  };

  const answer = (q: CopyrightQuestion, valueKey: string, label: string) =>
    findCandidates([...answers, { field: q.field, valueKey, label }]);

  /** Reports every problem at once, and moves to the first. */
  const isValid = (): boolean => {
    const problems = validateListingFields(
      { title, author, publicationYear, pageCount, price, stockQuantity },
      { requirePositivePrice: true },
    );
    setFieldErrors(problems);
    const first = (Object.keys(problems) as Field[])[0];
    if (first) form.current?.querySelector<HTMLElement>(`[name="${first}"]`)?.focus();
    return first === undefined;
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !isValid()) return;
    coverFillGeneration.current += 1;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      // PR 6 follow-up (the parked PR 5 reviewer observation, folded
      // in): the form now has a genre picker and a description field,
      // so a merchant-added book carries the merchant's OWN genre and
      // words instead of a hardcoded Genre.FICTION and an empty
      // description. The cover is only ever an Open Library link the
      // form found itself (lib/covers.ts), never one from Google
      // Books, which §4.6 forbids keeping.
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
          coverImageUrl: cover,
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
            ? `Added and linked. The match supplied ISBN ${asserted.recoveredIsbn13}; the ISBN on the listing stays as you typed it.`
            : 'Added and linked to the book you chose.',
        );
      } else {
        setMessage('Added. It stays a separate book until evidence or a reviewer links it.');
      }
      setCreatedBookId(null);
      clearCandidates();
      setPendingNote(null);
    } catch (err) {
      setError(errorText(err, 'The book was not added.'));
    } finally {
      setBusy(false);
    }
  };

  /** Ties a field to its error message, and clears the error on the next edit. */
  const check = (name: Field) => ({
    name,
    'aria-invalid': fieldErrors[name] !== undefined,
    'aria-describedby': fieldErrors[name] ? `${name}-error` : undefined,
    onInput: () => {
      if (fieldErrors[name]) setFieldErrors({ ...fieldErrors, [name]: undefined });
    },
  });
  const problem = (name: Field) =>
    fieldErrors[name] && (
      <span className="field-error" id={`${name}-error`}>
        {fieldErrors[name]}
      </span>
    );

  return (
    <div className="wrap page">
      <h1>Add a book</h1>
      <p className="lead">
        Fill in what is printed on the copy you have. Add the ISBN or look for a cover to show the
        real one.
      </p>
      <div className="add-book">
        <div className="add-book-preview">
          <div>
            <Cover src={cover} title={title || 'Title'} author={author || 'Author'} genre={genre} eager />
          </div>
          <p className="quiet">What buyers see</p>
        </div>

        <form ref={form} onSubmit={submit} noValidate>
          <div className="add-book-fields">
            <label className="field span-all">
              Title
              <input {...check('title')} value={title} onChange={(e) => editTitle(e.target.value)} required />
              {problem('title')}
            </label>
            <label className="field span-half">
              Author
              <input
                {...check('author')}
                value={author}
                onChange={(e) => editAuthor(e.target.value)}
                required
              />
              {problem('author')}
            </label>
            <label className="field span-half">
              Publisher <small>(optional)</small>
              <input value={publisher} onChange={(e) => setPublisher(e.target.value)} />
            </label>
            <label className="field span-half">
              ISBN <small>(leave blank if there is none)</small>
              <input value={isbn} onChange={(e) => editIsbn(e.target.value)} onBlur={fillCover} />
            </label>
            <label className="field span-half">
              Genre
              <select value={genre} onChange={(e) => setGenre(Number(e.target.value) as Genre)}>
                {GENRES.map((g) => (
                  <option key={g.value} value={g.value}>
                    {g.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field span-all">
              Description <small>(optional)</small>
              <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} />
            </label>
            <label className="field">
              Year <small>(optional)</small>
              <input
                {...check('publicationYear')}
                value={publicationYear}
                onChange={(e) => setPublicationYear(e.target.value)}
                inputMode="numeric"
              />
              {problem('publicationYear')}
            </label>
            <label className="field">
              Pages <small>(optional)</small>
              <input
                {...check('pageCount')}
                value={pageCount}
                onChange={(e) => setPageCount(e.target.value)}
                inputMode="numeric"
              />
              {problem('pageCount')}
            </label>
            <label className="field">
              Language
              <input value={language} onChange={(e) => setLanguage(e.target.value)} />
            </label>
            <label className="field">
              Price in dollars
              <input
                {...check('price')}
                value={price}
                onChange={(e) => setPrice(e.target.value)}
                inputMode="decimal"
              />
              {problem('price')}
            </label>
            <label className="field">
              Copies in stock
              <input
                {...check('stockQuantity')}
                value={stockQuantity}
                onChange={(e) => setStockQuantity(e.target.value)}
                inputMode="numeric"
              />
              {problem('stockQuantity')}
            </label>
            <CoverPicker
              value={cover}
              onChange={chooseCover}
              disabled={busy || createdBookId !== null}
              {...{ isbn, title, author, publisher, publicationYear, genre }}
            />
          </div>

          {isbn.trim() === '' && candidates === null && (
            <div className="card add-book-match">
              <h2>No ISBN?</h2>
              <p>The catalogue may already know this book. A title is enough to look.</p>
              <button
                type="button"
                className="btn btn-line"
                onClick={() => findCandidates()}
                disabled={busy || title === ''}
              >
                {busy ? 'Looking' : 'Find matching books'}
              </button>
            </div>
          )}

          {candidates !== null && (
            <fieldset className="card add-book-match">
              <legend className="sr-only">Is it one of these?</legend>
              <h2 aria-hidden="true">Is it one of these?</h2>
              {!pathbEnabled && (
                <p>Suggestions are turned off right now. The book will be added as a separate book.</p>
              )}
              {pathbEnabled && candidates.length === 0 && (
                <p>No match found. The book will be added as a separate book.</p>
              )}
              {pathbEnabled && candidates.length > 0 && (
                <p>A match only links your copy to the same book. You decide.</p>
              )}
              {answers.length > 0 && (
                <p>
                  Narrowed by: {answers.map((a) => a.label).join(', ')}{' '}
                  <button
                    type="button"
                    className="btn btn-text"
                    onClick={() => findCandidates()}
                    disabled={busy}
                  >
                    Start over
                  </button>
                </p>
              )}
              {pathbEnabled && question && (
                <div className="copyright-question" role="group" aria-label="Narrow the matches">
                  <p>
                    <b>Check the copyright page.</b> {question.questionEn}
                    {question.questionZh !== question.questionEn && (
                      <span lang="zh"> {question.questionZh}</span>
                    )}
                  </p>
                  <div className="btn-row">
                    {question.options.map((o) => (
                      <button
                        key={o.valueKey}
                        type="button"
                        className="btn btn-line"
                        disabled={busy}
                        onClick={() => answer(question, o.valueKey, o.en)}
                      >
                        {o.en}
                        {o.zh !== o.en && <span lang="zh">{o.zh}</span>}
                      </button>
                    ))}
                    <button
                      type="button"
                      className="btn btn-text"
                      disabled={busy}
                      onClick={() => answer(question, '', `${plainWords(question.field)}: can’t tell`)}
                    >
                      Not printed, or I can’t tell
                    </button>
                  </div>
                </div>
              )}
              <label className="candidate">
                <input
                  type="radio"
                  name="candidate"
                  checked={pickedEditionId === ''}
                  onChange={() => setPickedEditionId('')}
                />
                <span>
                  <strong>None of these</strong>
                  <span>A new, separate book</span>
                </span>
              </label>
              {candidates.map((c) => {
                const id = c.editionId.toString();
                return (
                  <div key={id} className="candidate-item">
                    <label className="candidate">
                      <input
                        type="radio"
                        name="candidate"
                        checked={pickedEditionId === id}
                        onChange={() => setPickedEditionId(id)}
                        disabled={c.outcome !== 'proposed'}
                      />
                      <span>
                        <strong>{c.workTitle || c.editionTitle}</strong>
                        <span>
                          {[
                            c.authorDisplay,
                            c.isbn13 && `ISBN ${c.isbn13}`,
                            `match score ${c.score.toFixed(2)}`,
                          ]
                            .filter(Boolean)
                            .join(', ')}
                        </span>
                        {c.outcome === 'rejected' && (
                          <span className="is-bad">
                            Can’t be linked: {plainWords(c.rejectReason).replace(':', ', ')}
                          </span>
                        )}
                        {c.outcome !== 'rejected' && c.workVeto.length > 0 && (
                          <span className="is-bad">Against the same book: {vetoText(c.workVeto)}</span>
                        )}
                      </span>
                    </label>
                    <EvidenceList
                      evidence={toEvidence([
                        ['Title', c.titleBand],
                        ['Author', c.authorBand],
                        ['Year', c.yearBand],
                        ['Publisher', c.publisherBand],
                        ['Language', c.languageBand],
                        ['Pages', c.pagesBand],
                      ])}
                    />
                  </div>
                );
              })}
            </fieldset>
          )}

          <div className="add-book-end">
            {pendingNote && (
              <p className="message" role="status">
                {pendingNote}
              </p>
            )}
            {error && (
              <p className="message message-bad" role="alert">
                {error}
                {createdBookId !== null && ' The listing was added but not linked. Try again to link it.'}
              </p>
            )}
            {message && (
              <p className="message" role="status">
                {message}{' '}
                <button type="button" className="btn btn-text" onClick={onDone}>
                  Back to books
                </button>
              </p>
            )}
            <button type="submit" className="btn btn-buy btn-wide" disabled={busy}>
              {busy ? 'Working' : 'Add book'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default AddBookForm;
