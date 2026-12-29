import { useState } from 'react';
import { Code, ConnectError } from '@connectrpc/connect';
import type { createMerchantClient } from '../api/client';
import { Genre, type Book } from '../gen/bookstore_pb';
import './AddBookForm.css';

// Listing edit (plan §16.6 item 43). The merchant corrects their own
// listing in place; stock stays with its own control. When an identity
// field changes (ISBN, title, author, publisher, year, pages, language),
// the Worker re-resolves the listing and re-scores its listing↔listing
// pairs, so a corrected title or author takes effect without a re-add.

type MerchantClient = ReturnType<typeof createMerchantClient>;

const GENRES: [Genre, string][] = [
  [Genre.GENRE_UNSPECIFIED, 'Unspecified'],
  [Genre.FICTION, 'Fiction'],
  [Genre.NON_FICTION, 'Non-Fiction'],
  [Genre.SCIENCE, 'Science'],
  [Genre.HISTORY, 'History'],
  [Genre.BIOGRAPHY, 'Biography'],
  [Genre.MYSTERY, 'Mystery'],
  [Genre.ROMANCE, 'Romance'],
  [Genre.FANTASY, 'Fantasy'],
  [Genre.SCIENCE_FICTION, 'Science Fiction'],
  [Genre.THRILLER, 'Thriller'],
  [Genre.HORROR, 'Horror'],
  [Genre.SELF_HELP, 'Self Help'],
  [Genre.BUSINESS, 'Business'],
  [Genre.TECHNOLOGY, 'Technology'],
  [Genre.CHILDREN, 'Children'],
];

const numberText = (n: number) => (n === 0 ? '' : String(n));

interface EditBookFormProps {
  client: MerchantClient;
  book: Book;
  onDone: () => void;
}

function EditBookForm({ client, book, onDone }: EditBookFormProps) {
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
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setError(null);
    setMessage(null);
    const year = publicationYear.trim() === '' ? 0 : Number(publicationYear);
    const pages = pageCount.trim() === '' ? 0 : Number(pageCount);
    const priceValue = price.trim() === '' ? Number.NaN : Number(price);
    if (!Number.isInteger(year) || !Number.isInteger(pages) || year < 0 || pages < 0) {
      setError('Year and page count must be whole numbers, not negative.');
      return;
    }
    if (!Number.isFinite(priceValue) || priceValue < 0) {
      setError('Enter a valid price.');
      return;
    }
    setBusy(true);
    try {
      const response = await client.updateBook({
        bookId: book.id,
        isbn: isbn.trim(),
        title: title.trim(),
        author: author.trim(),
        genre,
        publisher: publisher.trim(),
        publicationYear: year,
        pageCount: pages,
        language: language.trim(),
        coverImageUrl: book.coverImageUrl,
        description,
        price: priceValue,
      });
      setMessage(
        response.reresolved
          ? 'Saved. The listing is being matched again with the corrected details.'
          : 'Saved.',
      );
    } catch (err) {
      if (err instanceof ConnectError && err.code === Code.AlreadyExists) {
        setError('Another of your listings already has this ISBN.');
      } else if (err instanceof ConnectError && err.code === Code.NotFound) {
        setError('This listing is no longer yours to edit.');
      } else if (err instanceof ConnectError && err.code === Code.InvalidArgument) {
        setError('Some details are not valid. Check the fields and try again.');
      } else {
        setError('Save failed. Please try again.');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="add-book-form" onChange={() => { setMessage(null); setError(null); }}>
      <h2>Edit listing</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {message && (
        <p className="add-book-message" role="status">
          {message} <button onClick={onDone}>Back to books</button>
        </p>
      )}
      <label>
        ISBN (blank if the book has none)
        <input disabled={busy} value={isbn} onChange={(e) => setIsbn(e.target.value)} />
      </label>
      <label>
        Title
        <input disabled={busy} value={title} onChange={(e) => setTitle(e.target.value)} required />
      </label>
      <label>
        Author
        <input disabled={busy} value={author} onChange={(e) => setAuthor(e.target.value)} required />
      </label>
      <label>
        Publisher
        <input disabled={busy} value={publisher} onChange={(e) => setPublisher(e.target.value)} />
      </label>
      <label>
        Genre
        <select disabled={busy} value={genre} onChange={(e) => setGenre(Number(e.target.value) as Genre)}>
          {GENRES.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label>
        Description
        <textarea disabled={busy} value={description} onChange={(e) => setDescription(e.target.value)} rows={3} />
      </label>
      <label>
        Publication year
        <input
          disabled={busy}
          value={publicationYear}
          onChange={(e) => setPublicationYear(e.target.value)}
          inputMode="numeric"
        />
      </label>
      <label>
        Page count
        <input disabled={busy} value={pageCount} onChange={(e) => setPageCount(e.target.value)} inputMode="numeric" />
      </label>
      <label>
        Language
        <input disabled={busy} value={language} onChange={(e) => setLanguage(e.target.value)} />
      </label>
      <label>
        Price
        <input disabled={busy} value={price} onChange={(e) => setPrice(e.target.value)} inputMode="decimal" />
      </label>
      <div className="edit-book-actions">
        <button type="button" onClick={save} disabled={busy || title.trim() === '' || author.trim() === ''}>
          {busy ? 'Saving…' : 'Save changes'}
        </button>
        <button type="button" onClick={onDone} disabled={busy}>
          Cancel
        </button>
      </div>
    </div>
  );
}

export default EditBookForm;
