import { useState, useRef, useEffect, useCallback } from 'react';
import { API_BASE_URL } from '../api/baseUrl';
import Icon from './Icon';
import './Chat.css';
import './synthetic-badge.css';

interface BookRecommendation {
  book_id: number;
  title: string;
  author: string;
  price: number;
  is_synthetic: boolean;
  reason: string;
}

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  books?: BookRecommendation[];
  timestamp: Date;
  error?: boolean;
}

interface ChatProps {
  open: boolean;
  onClose: () => void;
  username: string;
  password: string;
  onBookClick: (bookId: number, title: string) => void;
}

const WELCOME_MESSAGE: ChatMessage = {
  role: 'assistant',
  content: 'Ask for a recommendation, or describe a book you half remember. Your question is sent to our AI providers to find matches; please don’t include personal details.',
  timestamp: new Date(),
};

// Quick-start prompts that teach users what the assistant can do
const SUGGESTIONS = [
  'Recommend science fiction',
  'Something about entrepreneurship',
  'Books for learning to code',
  'A mystery novel',
];

function Chat({ open, onClose, username, password, onBookClick }: ChatProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([WELCOME_MESSAGE]);
  const [inputMessage, setInputMessage] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [lastFailedMessage, setLastFailedMessage] = useState<string | null>(null);
  const windowRef = useRef<HTMLElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Keep the newest message in view, scrolling only the list, not the page
  useEffect(() => {
    messagesRef.current?.scrollTo({ top: messagesRef.current.scrollHeight });
  }, [messages, isLoading, open]);

  // Focus moves in when the chat opens and back to its opener when it closes
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    const input = inputRef.current;
    input?.focus();
    return () => {
      if (opener?.isConnected && opener !== document.body) opener.focus({ preventScroll: true });
    };
  }, [open]);

  const sendMessage = useCallback(async (text?: string, history: ChatMessage[] = messages) => {
    const messageText = (text ?? inputMessage).trim();
    if (!messageText || isLoading) return;

    const userMessage: ChatMessage = {
      role: 'user',
      content: messageText,
      timestamp: new Date(),
    };

    setMessages([...history, userMessage]);
    // A suggestion or "Try again" leaves the page once pressed. Focus goes to
    // the conversation then, not the box, which would open a phone's keyboard.
    if (text === undefined) {
      setInputMessage('');
      inputRef.current?.focus();
    } else {
      messagesRef.current?.focus({ preventScroll: true });
    }
    setLastFailedMessage(null);
    setIsLoading(true);

    let problem = 'The assistant couldn’t be reached. Check your connection and try again.';
    try {
      // Build context from the previous user messages (last 3)
      const context = history
        .filter((msg) => msg.role === 'user')
        .slice(-3)
        .map((msg) => msg.content);

      const response = await fetch(`${API_BASE_URL}/api/ai/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Basic ${btoa(`${username}:${password}`)}`,
        },
        body: JSON.stringify({ message: messageText, context }),
      });

      if (response.status === 429) {
        problem = 'That’s a lot of questions at once. Wait a minute, then try again.';
      }
      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const data = await response.json();

      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: data.reply,
          books: data.books && data.books.length > 0 ? data.books : undefined,
          timestamp: new Date(),
        },
      ]);
    } catch (error) {
      console.error('Error sending message:', error);
      setLastFailedMessage(messageText);
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: problem,
          timestamp: new Date(),
          error: true,
        },
      ]);
    } finally {
      setIsLoading(false);
    }
  }, [inputMessage, isLoading, messages, username, password]);

  const retryLastMessage = () => {
    if (!lastFailedMessage) return;
    // Without the failed exchange, or the question is sent as its own context
    sendMessage(lastFailedMessage, messages.slice(0, -2));
  };

  const startNewChat = () => {
    setMessages([{ ...WELCOME_MESSAGE, timestamp: new Date() }]);
    setLastFailedMessage(null);
    inputRef.current?.focus();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  };

  const showSuggestions = messages.length <= 1 && !isLoading;

  if (!open) return null;

  return (
    <section
      ref={windowRef}
      className="chat"
      role="dialog"
      aria-label="Book assistant"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
    >
      <div className="chat-head">
        <div>
          <h2>Book assistant</h2>
          <p>Answers are written by AI</p>
        </div>
        <button type="button" className="btn" onClick={startNewChat} disabled={isLoading}>
          New chat
        </button>
        <button type="button" className="btn btn-icon" onClick={onClose} aria-label="Close chat">
          <Icon name="close" />
        </button>
      </div>

      <div className="chat-messages" ref={messagesRef} role="log" aria-label="Conversation" tabIndex={0}>
        {messages.map((msg, idx) => (
          <div key={idx} className={`chat-message chat-${msg.role}${msg.error ? ' chat-failed' : ''}`}>
            <p>{msg.content}</p>
            {msg.error && lastFailedMessage && (
              <button type="button" className="btn btn-line" onClick={retryLastMessage}>
                Try again
              </button>
            )}
            {msg.books?.map((book) => (
              <button
                key={book.book_id}
                type="button"
                className="chat-book"
                onClick={() => {
                  onClose();
                  onBookClick(book.book_id, book.title);
                }}
              >
                <strong>{book.title}</strong>
                <span>{book.author}</span>
                {book.reason && <span>{book.reason}</span>}
                <span>
                  ${book.price.toFixed(2)}{' '}
                  {book.is_synthetic && <b className="synthetic-badge">Demo data</b>}
                </span>
                <span>Show on the shelf</span>
              </button>
            ))}
            {idx > 0 && (
              <time dateTime={msg.timestamp.toISOString()}>
                {msg.timestamp.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </time>
            )}
          </div>
        ))}
        {isLoading && <p className="chat-message chat-assistant">Looking through the shelves</p>}
      </div>

      {showSuggestions && (
        <div className="chat-suggestions" role="group" aria-label="Suggested questions">
          {SUGGESTIONS.map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              className="btn btn-line"
              onClick={() => sendMessage(suggestion)}
            >
              {suggestion}
            </button>
          ))}
        </div>
      )}

      <div className="chat-foot">
        <div className="chat-entry field">
          <textarea
            ref={inputRef}
            value={inputMessage}
            onChange={(e) => setInputMessage(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Ask about books"
            maxLength={1000}
            rows={1}
            aria-label="Message the book assistant"
          />
          <button
            type="button"
            className="btn btn-go btn-icon"
            onClick={() => sendMessage()}
            disabled={!inputMessage.trim() || isLoading}
            aria-label="Send message"
          >
            <Icon name="send" />
          </button>
        </div>
        <p>AI can make mistakes. Check important details.</p>
      </div>
    </section>
  );
}

export default Chat;
