import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Code, ConnectError } from '@connectrpc/connect';
import { createCustomerClient, createMerchantClient, isMerchantUser } from './api/client';
import { Book } from './gen/bookstore_pb';
import { CartItem } from './types/book';
import { errorText } from './lib/errors';
import { NO_FILTERS, navigate, parseRoute } from './lib/route';
import type { Filters } from './lib/route';
import { useRoute } from './lib/useRoute';
import AddBookForm from './components/AddBookForm';
import AppHeader from './components/AppHeader';
import BuyDialog from './components/BuyDialog';
import Cart from './components/Cart';
import Catalogue from './components/Catalogue';
import Chat from './components/Chat';
import CreationPage, { CreationsList } from './components/CreationPage';
import EditBookForm from './components/EditBookForm';
import Footer from './components/Footer';
import ReviewBand from './components/ReviewBand';
import SignIn from './components/SignIn';
import WorkPage from './components/WorkPage';

// Helper functions for session persistence
const SESSION_STORAGE_KEY = 'bookstore_session';

interface SessionData {
  username: string;
  authenticated: boolean;
  isMerchant: boolean;
}

const loadSession = (): SessionData | null => {
  try {
    const stored = localStorage.getItem(SESSION_STORAGE_KEY);
    if (stored) {
      return JSON.parse(stored);
    }
  } catch (e) {
    console.error('Failed to load session:', e);
  }
  return null;
};

const saveSession = (data: SessionData): void => {
  try {
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(data));
  } catch (e) {
    console.error('Failed to save session:', e);
  }
};

const clearSession = (): void => {
  try {
    localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch (e) {
    console.error('Failed to clear session:', e);
  }
};

const isFiltered = (f: Filters) =>
  Boolean(f.search || f.genre || f.author || f.minPrice > 0 || f.maxPrice > 0);

// This app restores scroll itself (see the layout effect in App).
window.history.scrollRestoration = 'manual';

function App() {
  const route = useRoute();

  // Someone who signed in here before only needs their password.
  const [resumeAs, setResumeAs] = useState<string | null>(() => loadSession()?.username || null);
  const [user, setUser] = useState<{ username: string; password: string } | null>(null);
  const isMerchant = user !== null && isMerchantUser(user.username);

  // The book list is stored as the outcome of the last completed fetch,
  // tagged with the key of the request that produced it. `books`, `loading`
  // and the visible `error` are derived from that during render (below), so
  // the fetch effect never has to set state synchronously.
  const [booksResult, setBooksResult] = useState<{
    key: string;
    books: Book[];
    totalCount: number;
    error: string | null;
  } | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const [cart, setCart] = useState<CartItem[]>([]);
  const [removed, setRemoved] = useState<{ item: CartItem; index: number } | null>(null);
  const [cartOpen, setCartOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [buying, setBuying] = useState<Book | null>(null);
  const [foundId, setFoundId] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');

  // Filters are part of the catalogue's URL. Other views keep the last ones,
  // so coming back shows the same shelf without loading it again.
  const [filters, setFilters] = useState(route.filters);
  if (route.view === 'books' && route.filters !== filters) setFilters(route.filters);

  const merchantOnly = ['add', 'edit', 'review'].includes(route.view);
  const view = merchantOnly && !isMerchant ? 'books' : route.view;

  // Memoized so the client identity only changes when credentials do —
  // the fetch effect depends on it, and an unstable client would refetch
  // every render.
  const customerClient = useMemo(
    () => (user ? createCustomerClient(user.username, user.password) : null),
    [user],
  );
  const merchantClient = useMemo(
    () => (user && isMerchant ? createMerchantClient(user.username, user.password) : null),
    [user, isMerchant],
  );

  // Identifies the current book-list request (user + filters + manual
  // refreshes). A stored result only counts as current while its key matches.
  const booksKey = JSON.stringify([user?.username, filters, refreshTick]);
  const books = booksResult?.books ?? [];
  const loading = booksResult?.key !== booksKey;
  const error = loading ? null : (booksResult?.error ?? null);

  // Buying and checking out bump the tick to re-run the fetch effect for
  // the same filters.
  const reloadBooks = useCallback(() => setRefreshTick((tick) => tick + 1), []);

  // Fetch the book list on login and on every filter change. All state
  // updates happen after the await, in the async continuation — nothing
  // sets state synchronously in the effect (react-hooks/set-state-in-effect).
  // The cancelled flag drops a stale response when a newer request has
  // already superseded this one.
  useEffect(() => {
    if (!customerClient) return;

    let cancelled = false;
    (async () => {
      try {
        const response = await customerClient.getAvailableBooks({
          searchQuery: filters.search,
          genreFilter: filters.genre,
          authorFilter: filters.author,
          minPrice: filters.minPrice,
          maxPrice: filters.maxPrice,
          sortOrder: 0,
          page: 1,
          pageSize: 50,
        });
        if (cancelled) return;
        setBooksResult({
          key: booksKey,
          books: response.books,
          totalCount: response.totalCount,
          error: null,
        });

        // Bring the cart in line with fresh stock. A book missing from the
        // response is only gone from the shop when the response was the whole
        // shop; otherwise a filter merely left it out, and it stays.
        const wholeShop = !isFiltered(filters) && response.totalCount <= response.books.length;
        const fresh = new Map(response.books.map((book) => [book.id, book]));
        setCart((prev) =>
          prev.flatMap((item) => {
            const book = fresh.get(item.book.id);
            if (!book) return wholeShop ? [] : [item];
            const quantity = Math.min(item.quantity, book.stockQuantity);
            return quantity > 0 ? [{ book, quantity }] : [];
          }),
        );
      } catch (err) {
        if (cancelled) return;
        setBooksResult((prev) => ({
          key: booksKey,
          books: prev?.books ?? [],
          totalCount: prev?.totalCount ?? 0,
          error: errorText(err, 'The shop could not be reached.'),
        }));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [customerClient, booksKey, filters]);

  // A new view starts at its top with focus on its content; Back returns to
  // where the reader was. A layout effect, so it runs before the catalogue
  // scrolls to a book the assistant found.
  const main = useRef<HTMLElement>(null);
  const page = `${view}:${route.id ?? ''}`;
  const lastPage = useRef(page);
  useLayoutEffect(() => {
    if (lastPage.current === page) return;
    lastPage.current = page;
    main.current?.focus({ preventScroll: true });
    window.scrollTo(0, (window.history.state as { y?: number } | null)?.y ?? 0);
  }, [page]);

  const signIn = async (username: string, password: string): Promise<string | null> => {
    try {
      // The smallest authenticated read: a wrong password is reported on the
      // sign-in form instead of beside an empty shop.
      await createCustomerClient(username, password).getAvailableBooks({ page: 1, pageSize: 1 });
    } catch (err) {
      if (err instanceof ConnectError && err.code === Code.Unauthenticated) {
        return 'That username and password don’t match. Try again.';
      }
      return `${errorText(err, 'The shop could not be reached.')} Try again in a moment.`;
    }
    setUser({ username, password });
    setResumeAs(null);
    // Persist session to localStorage (never store password)
    saveSession({ username, authenticated: true, isMerchant: isMerchantUser(username) });
    return null;
  };

  const signOut = () => {
    setUser(null);
    setBooksResult(null);
    setCart([]);
    setRemoved(null);
    setChatOpen(false);
    clearSession();
    navigate({ view: 'books' });
  };

  const forgetSession = () => {
    setResumeAs(null);
    clearSession();
  };

  const addToCart = (book: Book) => {
    const inCart = cart.find((item) => item.book.id === book.id)?.quantity ?? 0;
    if (inCart >= book.stockQuantity) return; // Every copy is already in the cart
    setCart(
      inCart > 0
        ? cart.map((item) => (item.book.id === book.id ? { ...item, quantity: inCart + 1 } : item))
        : [...cart, { book, quantity: 1 }],
    );
    setAnnouncement(`Added ${book.title} to the cart. ${inCart + 1} in cart.`);
  };

  const removeFromCart = (bookId: bigint) => {
    const index = cart.findIndex((item) => item.book.id === bookId);
    if (index < 0) return;
    setRemoved({ item: cart[index], index });
    setCart(cart.filter((item) => item.book.id !== bookId));
  };

  const updateCartQuantity = (bookId: bigint, quantity: number) => {
    if (quantity <= 0) {
      removeFromCart(bookId);
      return;
    }
    setCart(cart.map((item) => (item.book.id === bookId ? { ...item, quantity } : item)));
  };

  const undoRemove = () => {
    if (!removed) return;
    setCart([...cart.slice(0, removed.index), removed.item, ...cart.slice(removed.index)]);
    setRemoved(null);
  };

  const openCart = () => {
    setRemoved(null);
    setCartOpen(true);
  };

  const checkOut = async () => {
    if (!customerClient) return;
    await customerClient.checkoutCart({
      items: cart.map((item) => ({ bookId: item.book.id, quantity: item.quantity })),
    });
    setCart([]);
    setRemoved(null);
    reloadBooks();
  };

  const buyNow = async (book: Book) => {
    if (!customerClient) return;
    await customerClient.purchaseBook({ bookId: book.id, quantity: 1 });
    reloadBooks();
  };

  const filterByText = (text: Omit<Filters, 'genre'>) => {
    // Read the address now: this runs after a typing pause, and the genre or
    // even the view may have changed since.
    const current = parseRoute(window.location.search);
    if (current.view !== 'books') return;
    const { search, author, minPrice, maxPrice } = current.filters;
    // One Back step per search, not one per pause.
    const refining = Boolean(search || author || minPrice || maxPrice);
    navigate({ view: 'books', filters: { ...current.filters, ...text } }, { replace: refining });
  };

  const showFoundBook = (bookId: number, title: string) => {
    const id = String(bookId);
    const listed = books.some((book) => book.id.toString() === id);
    navigate({ view: 'books', filters: listed ? filters : { ...NO_FILTERS, search: title } });
    setFoundId(id);
  };
  const clearFound = useCallback(() => setFoundId(null), []);

  if (!user || !customerClient) {
    return <SignIn key={resumeAs} resumeAs={resumeAs} onSignIn={signIn} onForget={forgetSession} />;
  }

  return (
    <div className="flex min-h-dvh flex-col">
      <AppHeader
        view={view}
        filters={filters}
        username={user.username}
        isMerchant={isMerchant}
        cartCount={cart.reduce((sum, item) => sum + item.quantity, 0)}
        onOpenCart={openCart}
        onOpenChat={() => setChatOpen(true)}
        onSignOut={signOut}
      />

      <main id="content" ref={main} tabIndex={-1}>
        {view === 'books' && (
          <Catalogue
            books={books}
            totalCount={booksResult?.totalCount ?? 0}
            loading={loading}
            error={error}
            filters={filters}
            onGenre={(genre) => navigate({ view: 'books', filters: { ...filters, genre } })}
            onText={filterByText}
            onClear={() => navigate({ view: 'books' })}
            onRetry={reloadBooks}
            onAsk={() => setChatOpen(true)}
            cart={cart}
            onBuyNow={setBuying}
            onAddToCart={addToCart}
            ownStore={isMerchant ? user.username : null}
            foundId={foundId}
            onFoundDone={clearFound}
          />
        )}
        {view === 'work' && route.id !== null && (
          <WorkPage
            key={page}
            client={customerClient}
            bookId={route.id}
            book={books.find((book) => book.id === route.id)}
            filters={filters}
            isMerchant={isMerchant}
            onBought={reloadBooks}
            onShowCreation={(id) => navigate({ view: 'shelf', id })}
          />
        )}
        {view === 'shelves' && <CreationsList client={customerClient} />}
        {view === 'shelf' && route.id !== null && (
          <CreationPage key={page} client={customerClient} creationId={route.id} username={user.username} />
        )}
        {view === 'add' && merchantClient && (
          <AddBookForm
            client={merchantClient}
            onDone={() => {
              navigate({ view: 'books' });
              reloadBooks();
            }}
          />
        )}
        {view === 'edit' && route.id !== null && merchantClient && (
          <EditBookForm
            key={page}
            client={merchantClient}
            customerClient={customerClient}
            bookId={route.id}
            book={books.find((book) => book.id === route.id)}
            storeName={user.username}
            filters={filters}
            onSaved={reloadBooks}
          />
        )}
        {view === 'review' && merchantClient && (
          <ReviewBand
            client={merchantClient}
            customerClient={customerClient}
            books={loading ? null : books}
          />
        )}
      </main>

      <Footer />

      <p className="sr-only" role="status">
        {announcement}
      </p>

      {cartOpen && (
        <Cart
          items={cart}
          removed={removed?.item ?? null}
          onUndo={undoRemove}
          onUpdateQuantity={updateCartQuantity}
          onRemove={removeFromCart}
          onCheckout={checkOut}
          onClose={() => setCartOpen(false)}
        />
      )}
      {buying && (
        <BuyDialog
          title={buying.title}
          storeName={buying.storeName}
          price={buying.price}
          onBuy={() => buyNow(buying)}
          onClose={() => setBuying(null)}
        />
      )}
      {/* Stays mounted while closed, so the conversation is kept. */}
      <Chat
        open={chatOpen}
        onClose={() => setChatOpen(false)}
        username={user.username}
        password={user.password}
        onBookClick={showFoundBook}
      />
    </div>
  );
}

export default App;
