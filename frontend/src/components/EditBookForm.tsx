import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Code, ConnectError } from '@connectrpc/connect';
import type { createCustomerClient, createMerchantClient } from '../api/client';
import { Genre, type Book } from '../gen/bookstore_pb';
import { errorText } from '../lib/errors';
import { GENRES } from '../lib/genres';
import { validateListingFields } from '../lib/listing';
import type { Filters } from '../lib/route';
import { usePageTitle } from '../lib/usePageTitle';
import CoverPicker from './CoverPicker';
import { Cover } from './Jacket';
import Link from './Link';
import './AddBookForm.css';

// Listing edit (plan §16.6 item 43). The merchant corrects their own
// listing in place; stock stays with its own control. When an identity
// field changes (ISBN, title, author, publisher, year, pages, language),
// the Worker re-resolves the listing and re-scores its listing↔listing
// pairs, so a corrected title or author takes effect without a re-add.

type MerchantClient = ReturnType<typeof createMerchantClient>;
type Field = 'title' | 'author' | 'publicationYear' | 'pageCount' | 'price';

const numberText = (n: number) => (n === 0 ? '' : String(n));

const saveError = (err: unknown): string => {
  if (err instanceof ConnectError) {
    if (err.code === Code.AlreadyExists) return 'Another of your listings already has this ISBN.';
    if (err.code === Code.NotFound) return 'This listing is no longer yours to edit.';
    if (err.code === Code.InvalidArgument) {
      return 'Some details are not valid. Check the fields and try again.';
    }
  }
  return errorText(err, 'Your changes were not saved.');
};

function Fields({ client, book, filters, onSaved }: {
  client: MerchantClient;
  book: Book;
  filters: Filters;
  onSaved: () => void;
}) {
  const form = useRef<HTMLFormElement>(null);
  const [isbn, setIsbn] = useState(book.isbn);
  const [title, setTitle] = useState(book.title);
  const [author, setAuthor] = useState(book.author);
  const [publisher, setPublisher] = useState(book.publisher);
  const [publicationYear, setPublicationYear] = useState(numberText(book.publicationYear));
  const [pageCount, setPageCount] = useState(numberText(book.pageCount));
  const [language, setLanguage] = useState(book.language);
  const [genre, setGenre] = useState<Genre>(book.genre);
  const [description, setDescription] = useState(book.description);
  const [price, setPrice] = useState(String(book.price));
  const [cover, setCover] = useState(book.coverImageUrl);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<Field, string>>>({});

  // A cover belongs to the edition the ISBN named, as on Add a book:
  // correcting the ISBN drops it rather than saving the old edition's
  // cover under the new one. The picker still offers it as the current
  // cover, so keeping it is one explicit pick.
  const editIsbn = (value: string) => {
    if (value !== isbn) setCover('');
    setIsbn(value);
  };

  /** Reports every problem at once, and moves to the first. */
  const isValid = (): boolean => {
    const problems = validateListingFields(
      { title, author, publicationYear, pageCount, price },
      { requirePositivePrice: false },
    );
    setFieldErrors(problems);
    const first = (Object.keys(problems) as Field[])[0];
    if (first) form.current?.querySelector<HTMLElement>(`[name="${first}"]`)?.focus();
    return first === undefined;
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setMessage(null);
    if (!isValid()) return;
    setBusy(true);
    try {
      const response = await client.updateBook({
        bookId: book.id,
        isbn: isbn.trim(),
        title: title.trim(),
        author: author.trim(),
        genre,
        publisher: publisher.trim(),
        publicationYear: Number(publicationYear),
        pageCount: Number(pageCount),
        language: language.trim(),
        coverImageUrl: cover,
        description,
        price: Number(price),
      });
      setMessage(
        response.reresolved
          ? 'Saved. The listing is being matched again with the corrected details.'
          : 'Saved.',
      );
      onSaved();
    } catch (err) {
      setError(saveError(err));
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
    <div className="add-book">
      <div className="add-book-preview">
        <div>
          <Cover src={cover} title={title || 'Title'} author={author || 'Author'} genre={genre} eager />
        </div>
        <p className="quiet">What buyers see</p>
      </div>

      <form
        ref={form}
        onSubmit={save}
        onChange={() => {
          setMessage(null);
          setError(null);
        }}
        noValidate
      >
        <fieldset className="add-book-fields" disabled={busy}>
          <legend className="sr-only">Listing details</legend>
          <label className="field span-all">
            Title
            <input {...check('title')} value={title} onChange={(e) => setTitle(e.target.value)} required />
            {problem('title')}
          </label>
          <label className="field span-half">
            Author
            <input {...check('author')} value={author} onChange={(e) => setAuthor(e.target.value)} required />
            {problem('author')}
          </label>
          <label className="field span-half">
            Publisher <small>(optional)</small>
            <input value={publisher} onChange={(e) => setPublisher(e.target.value)} />
          </label>
          <label className="field span-half">
            ISBN <small>(if it has one)</small>
            <input name="isbn" value={isbn} onChange={(e) => editIsbn(e.target.value)} />
          </label>
          <label className="field span-half">
            Genre
            <select name="genre" value={genre} onChange={(e) => setGenre(Number(e.target.value) as Genre)}>
              <option value={Genre.GENRE_UNSPECIFIED}>Not set</option>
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
          <CoverPicker
            value={cover}
            onChange={setCover}
            {...{ isbn, title, author, publisher, publicationYear, genre }}
          />
        </fieldset>

        <div className="add-book-end">
          {error && (
            <p className="message message-bad" role="alert">
              {error}
            </p>
          )}
          {message && (
            <p className="message" role="status">
              {message}{' '}
              <Link className="btn btn-text" to={{ view: 'books', filters }}>
                Back to books
              </Link>
            </p>
          )}
          <button type="submit" className="btn btn-buy btn-wide" disabled={busy}>
            {busy ? 'Saving' : 'Save changes'}
          </button>
        </div>
      </form>
    </div>
  );
}

interface EditBookFormProps {
  client: MerchantClient;
  customerClient: ReturnType<typeof createCustomerClient>;
  bookId: bigint;
  /** The listing, when the catalogue has it loaded. */
  book?: Book;
  /** The signed-in merchant's store: only its listings can be edited. */
  storeName: string;
  filters: Filters;
  onSaved: () => void;
}

function EditBookForm({
  client,
  customerClient,
  bookId,
  book: listedBook,
  storeName,
  filters,
  onSaved,
}: EditBookFormProps) {
  usePageTitle('Edit listing');
  // Kept from the first load: a refresh of the catalogue after saving must
  // not replace what is in the form.
  const [book, setBook] = useState<Book | null>(listedBook ?? null);
  const [error, setError] = useState<string | null>(null);

  // From a shared link or a reload the catalogue may not have the listing.
  const known = book !== null;
  useEffect(() => {
    if (known) return;
    let cancelled = false;
    customerClient.getBookDetails({ bookId }).then(
      (response) => {
        if (cancelled) return;
        if (response.book) setBook(response.book);
        else setError('This listing was not found.');
      },
      (err) => {
        if (cancelled) return;
        const missing = err instanceof ConnectError && err.code === Code.NotFound;
        setError(missing ? 'This listing was not found.' : errorText(err, 'The listing could not be loaded.'));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [customerClient, bookId, known]);

  const notOwn = book !== null && book.storeName !== storeName;

  return (
    <div className="wrap page">
      <Link className="back-link" to={{ view: 'books', filters }}>
        Back to books
      </Link>
      <h1>Edit listing</h1>
      {error || notOwn ? (
        <p className="lead" role="alert">
          {error ?? 'This listing belongs to another store, so you can’t edit it.'}
        </p>
      ) : book === null ? (
        <p role="status">Loading the listing</p>
      ) : (
        <>
          <p className="lead">
            Correct what buyers see. If you change what identifies the book, such as its title or ISBN, it is
            matched again.
          </p>
          <Fields client={client} book={book} filters={filters} onSaved={onSaved} />
        </>
      )}
    </div>
  );
}

export default EditBookForm;
