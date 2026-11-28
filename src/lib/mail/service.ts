import type { MailAccount, MailDomain, MailMessage, DetailedMailMessage } from './types';
import { MailTmClient } from './mailtm-client';
import { InboxesClient, INBOXES_KNOWN_DOMAINS } from './inboxes-client';
import { TempMailLolClient } from './tempmaillol-client';
import { GuerrillaMailClient, GUERRILLA_DOMAINS } from './guerrilla-client';
import { MockClient, type MockSampleType } from './mock-client';
import { StorageManager } from '../utils/storage';
import { soundNotifier } from '../utils/sound';
import { escapeHtml } from '../utils/sanitize';

/**
 * The inbox can no longer be read and retrying will not help: `auth` — the
 * provider rejects the saved password (account deleted, or none was saved);
 * `expired` — the provider ended the inbox's lifetime.
 */
export class MailboxAccessError extends Error {
  constructor(readonly reason: 'auth' | 'expired') {
    super(reason === 'auth' ? 'Mailbox credentials rejected' : 'Mailbox expired');
    this.name = 'MailboxAccessError';
  }
}

export class MailService {
  /**
   * Initializes or restores the user's active temporary mailbox
   */
  static async getOrCreateAccount(
    forceNew: boolean = false,
    preferredProvider?: 'mailtm' | 'inboxes' | 'tempmaillol' | 'guerrilla',
    excludeDomain?: string
  ): Promise<MailAccount> {
    if (!forceNew) {
      const stored = StorageManager.getCurrentAccount();
      if (stored && stored.address) {
        if (stored.provider === 'secmail') {
          const migrated = await this.migrateSecmailAccount(stored);
          if (migrated) return migrated;
        }
        // Migrate legacy accounts that stored absolute provider URLs —
        // all traffic now flows through the same-origin /api/mail/... proxy.
        if (stored.provider === 'mailtm') {
          stored.apiBase = MailTmClient.getApiBase(stored.apiBase);
          StorageManager.setCurrentAccount(stored);
        }
        return stored;
      }
    }

    // Get all available live domains across providers
    const allDomains = await this.getAvailableDomains();

    // Filter active domains and optionally exclude the previous domain for visible rotation.
    // getAvailableDomains() returns the mock domains (all `isActive`) when every
    // provider is down; they must not count as live, or the whole provider
    // chain below runs a second time before landing on the mock inbox anyway.
    let pool = allDomains.filter((d) => d.isActive && d.provider !== 'mock');
    if (pool.length === 0) {
      const account = await MockClient.createAccount();
      StorageManager.setCurrentAccount(account);
      return account;
    }
    if (excludeDomain && pool.length > 1) {
      const filtered = pool.filter((d) => d.domain.toLowerCase() !== excludeDomain.toLowerCase());
      if (filtered.length > 0) {
        pool = filtered;
      }
    }

    if (preferredProvider) {
      const providerPool = pool.filter((d) => d.provider === preferredProvider);
      if (providerPool.length > 0) {
        pool = providerPool;
      }
    }

    // Pick a random domain from the candidate pool
    const selected = pool[Math.floor(Math.random() * pool.length)];
    const chosenDomain = selected?.domain;
    const targetProvider = selected?.provider || preferredProvider || 'mailtm';

    if (targetProvider === 'inboxes') {
      try {
        const account = await InboxesClient.createAccount(undefined, chosenDomain);
        StorageManager.setCurrentAccount(account);
        return account;
      } catch (err) {
        console.warn('Inboxes random create failed, falling back:', err);
      }
    } else if (targetProvider === 'tempmaillol') {
      try {
        const account = await TempMailLolClient.createAccount();
        StorageManager.setCurrentAccount(account);
        return account;
      } catch (err) {
        console.warn('TempMail.lol random create failed, falling back:', err);
      }
    } else if (targetProvider === 'guerrilla') {
      try {
        const account = await GuerrillaMailClient.createAccount(undefined, chosenDomain);
        StorageManager.setCurrentAccount(account);
        return account;
      } catch (err) {
        console.warn('Guerrilla random create failed, falling back:', err);
      }
    } else {
      try {
        const account = await MailTmClient.createAccount(undefined, chosenDomain);
        StorageManager.setCurrentAccount(account);
        return account;
      } catch (err) {
        console.warn('Mail.tm random create failed, falling back:', err);
      }
    }

    // Fallbacks if specific pick failed — ordered to match the documented
    // chain (preferred → Mail.tm → Inboxes → TempMail.lol → Guerrilla → Mock)
    // and skipping the provider that already failed above.
    if (targetProvider !== 'mailtm') {
      try {
        const account = await MailTmClient.createAccount();
        StorageManager.setCurrentAccount(account);
        return account;
      } catch (err) {
        console.warn('Mail.tm fallback create failed:', err);
      }
    }

    if (targetProvider !== 'inboxes') {
      try {
        const account = await InboxesClient.createAccount();
        StorageManager.setCurrentAccount(account);
        return account;
      } catch (err) {
        console.warn('Inboxes fallback create failed:', err);
      }
    }

    if (targetProvider !== 'tempmaillol') {
      try {
        const account = await TempMailLolClient.createAccount();
        StorageManager.setCurrentAccount(account);
        return account;
      } catch (err) {
        console.warn('TempMail.lol fallback create failed:', err);
      }
    }

    if (targetProvider !== 'guerrilla') {
      try {
        const account = await GuerrillaMailClient.createAccount();
        StorageManager.setCurrentAccount(account);
        return account;
      } catch (err) {
        console.warn('Guerrilla fallback create failed:', err);
      }
    }

    // Mock fallback (simulated inbox — cannot receive real email). The UI
    // surfaces a warning whenever an account lands here.
    const account = await MockClient.createAccount();
    StorageManager.setCurrentAccount(account);
    return account;
  }

  /**
   * Fetches available domain names across all live providers simultaneously.
   * Note: 1secmail is intentionally excluded — its public API was shut down.
   */
  static async getAvailableDomains(): Promise<MailDomain[]> {
    const allDomains: MailDomain[] = [];

    // Fetch from all top providers concurrently
    const [mailtmRes, inboxesRes, tempmailLolRes, guerrillaRes] = await Promise.allSettled([
      MailTmClient.getDomains(),
      InboxesClient.getDomains(),
      TempMailLolClient.getDomains(),
      GuerrillaMailClient.getDomains(),
    ]);

    if (mailtmRes.status === 'fulfilled' && mailtmRes.value.length > 0) {
      allDomains.push(...mailtmRes.value);
    }

    if (inboxesRes.status === 'fulfilled' && inboxesRes.value.length > 0) {
      allDomains.push(...inboxesRes.value);
    }

    if (tempmailLolRes.status === 'fulfilled' && tempmailLolRes.value.length > 0) {
      allDomains.push(...tempmailLolRes.value);
    }

    if (guerrillaRes.status === 'fulfilled' && guerrillaRes.value.length > 0) {
      allDomains.push(...guerrillaRes.value);
    }

    if (allDomains.length > 0) {
      return allDomains;
    }

    return MockClient.getDomains();
  }

  /**
   * Creates a custom account with user-chosen prefix and domain, automatically routing to the correct provider.
   * Routing prefers the explicit provider hint (set by the custom-inbox modal)
   * and otherwise falls back to exact domain matching — never loose substrings.
   */
  static async createCustomAccount(
    prefix: string,
    domain: string,
    providerHint?: 'mailtm' | 'inboxes' | 'guerrilla'
  ): Promise<MailAccount> {
    const cleanPrefix = prefix.toLowerCase().replace(/[^a-z0-9._-]/g, '');
    if (!cleanPrefix) {
      throw new Error('Username must contain at least one letter, number, dot, underscore, or dash.');
    }
    if (/^[._-]|[._-]$|\.\./.test(cleanPrefix)) {
      throw new Error('Username cannot start or end with a symbol, or contain ".." — please adjust it.');
    }
    const normalizedDomain = domain.toLowerCase();

    const isGuerrilla = providerHint === 'guerrilla' || (!providerHint && GUERRILLA_DOMAINS.includes(normalizedDomain));
    const isInboxes = providerHint === 'inboxes' || (!providerHint && INBOXES_KNOWN_DOMAINS.includes(normalizedDomain));

    if (isGuerrilla) {
      const account = await GuerrillaMailClient.createAccount(cleanPrefix, normalizedDomain);
      StorageManager.setCurrentAccount(account);
      return account;
    } else if (isInboxes) {
      const account = await InboxesClient.createAccount(cleanPrefix, normalizedDomain);
      StorageManager.setCurrentAccount(account);
      return account;
    } else {
      const account = await MailTmClient.createAccount(cleanPrefix, normalizedDomain);
      StorageManager.setCurrentAccount(account);
      return account;
    }
  }

  /**
   * Reopens an existing Mail.tm / Mail.gw inbox from its address + password —
   * the only providers with a password. Throws `UNAUTHORIZED` on bad
   * credentials.
   */
  static async loginAccount(address: string, password: string): Promise<MailAccount> {
    const account = await MailTmClient.loginExisting(address, password);
    StorageManager.setCurrentAccount(account);
    return account;
  }

  /**
   * Persists a renewed token without hijacking the active inbox: a poll for
   * inbox A can finish after the user has already switched to inbox B.
   */
  private static persistRenewedAccount(account: MailAccount): void {
    const current = StorageManager.getCurrentAccount();
    if (current && current.address.toLowerCase() === account.address.toLowerCase()) {
      StorageManager.setCurrentAccount(account);
    } else {
      StorageManager.addSavedAccount(account);
    }
  }

  /**
   * Fetches messages for an account.
   * Merges incoming remote messages with locally stored messages in browser localStorage,
   * guaranteeing that received emails are NEVER lost when the provider server purges them after a few minutes.
   */
  static async getMessages(account: MailAccount, isInitialLoad: boolean = false): Promise<MailMessage[]> {
    const previousMsgs = StorageManager.getCachedMessages(account.address);
    const prevIds = new Set(previousMsgs.map((m) => m.id));

    let remoteMessages: MailMessage[] = [];
    let fetchSucceeded = false;

    try {
      if (account.provider === 'mailtm' && account.token) {
        remoteMessages = await MailTmClient.getMessages(account.token, account.apiBase);
        fetchSucceeded = true;
      } else if (account.provider === 'inboxes') {
        // Inboxes fabricates the address client-side; verify the upstream is
        // actually reachable before claiming success, otherwise the user gets
        // a silent empty inbox with no mock-fallback warning.
        remoteMessages = await InboxesClient.getMessages(account.address);
        fetchSucceeded = true;
      } else if (account.provider === 'tempmaillol' && account.token) {
        remoteMessages = await TempMailLolClient.getMessages(account.token, account.address);
        fetchSucceeded = true;
      } else if (account.provider === 'guerrilla') {
        // A missing token is resumed below like an expired one.
        remoteMessages = await GuerrillaMailClient.getMessages(account.token, account.address);
        fetchSucceeded = true;
      } else {
        remoteMessages = await MockClient.getMessages(account.address);
        fetchSucceeded = true;
      }
    } catch (err: any) {
      if (err?.message === 'UNAUTHORIZED' && account.provider === 'mailtm') {
        // Token rejected — silently renew it with the stored password so the
        // user keeps their address (previously this silently swapped in a
        // brand-new mailbox, losing the user's address without consent).
        if (!account.password) {
          throw new MailboxAccessError('auth');
        }
        try {
          const freshToken = await MailTmClient.login(account.address, account.password, account.apiBase);
          account.token = freshToken;
          this.persistRenewedAccount(account);
          remoteMessages = await MailTmClient.getMessages(freshToken, account.apiBase);
          fetchSucceeded = true;
        } catch (renewErr: any) {
          console.warn('Token renewal failed, using cached messages:', renewErr);
          // A rejected password is final (the provider deleted the account);
          // anything else is transient and the next poll retries.
          throw renewErr?.message === 'UNAUTHORIZED' ? new MailboxAccessError('auth') : err;
        }
      } else if (err?.message === 'SESSION_EXPIRED' && account.provider === 'guerrilla') {
        try {
          account.token = await GuerrillaMailClient.resumeSession(account.address);
          this.persistRenewedAccount(account);
          remoteMessages = await GuerrillaMailClient.getMessages(account.token, account.address);
          fetchSucceeded = true;
        } catch (resumeErr) {
          console.warn('Guerrilla session resume failed, using cached messages:', resumeErr);
        }
      } else if (err?.message === 'EXPIRED') {
        throw new MailboxAccessError('expired');
      } else {
        console.warn('Remote fetch failed, falling back to local storage cache:', err);
      }
    }

    let finalMessages: MailMessage[];
    if (fetchSucceeded) {
      // Merge remote messages with existing cache to permanently keep emails even after server deletion
      finalMessages = StorageManager.mergeAndSaveMessages(account.address, remoteMessages);
    } else {
      finalMessages = previousMsgs;
    }

    // Check if new emails arrived compared to previous state
    const newItems = finalMessages.filter((m) => !prevIds.has(m.id));

    // Play chime whenever new incoming email arrives
    if (newItems.length > 0 && !isInitialLoad) {
      soundNotifier.playNotificationChime();
    }

    // Proactively prefetch full email contents into localStorage for new items
    // so user can read full email body even if provider server purges it shortly
    if (fetchSucceeded && newItems.length > 0) {
      this.prefetchMessageDetails(account, newItems);
    }

    return finalMessages;
  }

  /**
   * Background pre-fetches and saves full email bodies into localStorage cache
   * so emails are permanently preserved even if the provider purges them shortly.
   */
  private static prefetchMessageDetails(account: MailAccount, newMessages: MailMessage[]): void {
    if (!newMessages || newMessages.length === 0) return;
    const accountAddress = account.address;

    setTimeout(async () => {
      if (StorageManager.getCurrentAccount()?.address.toLowerCase() !== accountAddress.toLowerCase()) {
        return;
      }
      for (const msg of newMessages) {
        try {
          const cached = StorageManager.getCachedMessageDetail(accountAddress, msg.id);
          if (!cached || (!cached.html?.length && !cached.text)) {
            let detail: DetailedMailMessage | null = null;
            if (account.provider === 'mailtm' && account.token) {
              detail = await MailTmClient.getMessageDetail(account.token, msg.id, account.apiBase);
            } else if (account.provider === 'inboxes') {
              detail = await InboxesClient.getMessageDetail(accountAddress, msg.id);
            } else if (account.provider === 'tempmaillol') {
              detail = await TempMailLolClient.getMessageDetail(accountAddress, msg.id);
            } else if (account.provider === 'guerrilla') {
              detail = await GuerrillaMailClient.getMessageDetail(account.token || '', msg.id);
            } else if (account.provider === 'mock') {
              detail = await MockClient.getMessageDetail(accountAddress, msg.id);
            }

            if (detail) {
              detail.seen = detail.seen || msg.seen;
              StorageManager.setCachedMessageDetail(accountAddress, detail);
            }
          }
        } catch (e) {
          console.debug('Background prefetch detail note:', e);
        }
      }
    }, 100);
  }

  /**
   * Fetches full body content and attachments for a specific message.
   * Checks browser localStorage cache first, then fetches remotely and caches permanently.
   */
  static async getMessageDetail(account: MailAccount, messageId: string): Promise<DetailedMailMessage> {
    // 1. Check local storage cache first
    const cachedDetail = StorageManager.getCachedMessageDetail(account.address, messageId);
    if (cachedDetail && (cachedDetail.html?.length > 0 || cachedDetail.text)) {
      if (!cachedDetail.seen) {
        cachedDetail.seen = true;
        StorageManager.setCachedMessageDetail(account.address, cachedDetail);
        StorageManager.markMessageSeen(account.address, messageId);
      }
      return cachedDetail;
    }

    // 2. Try fetching from remote provider
    try {
      let detail: DetailedMailMessage;
      if (account.provider === 'mailtm' && account.token) {
        try {
          detail = await MailTmClient.getMessageDetail(account.token, messageId, account.apiBase);
        } catch (err: any) {
          if (err?.message === 'UNAUTHORIZED' && account.password) {
            const freshToken = await MailTmClient.login(account.address, account.password, account.apiBase);
            account.token = freshToken;
            this.persistRenewedAccount(account);
            detail = await MailTmClient.getMessageDetail(freshToken, messageId, account.apiBase);
          } else {
            throw err;
          }
        }
      } else if (account.provider === 'inboxes') {
        detail = await InboxesClient.getMessageDetail(account.address, messageId);
      } else if (account.provider === 'tempmaillol') {
        detail = await TempMailLolClient.getMessageDetail(account.address, messageId);
      } else if (account.provider === 'guerrilla' && account.token) {
        detail = await GuerrillaMailClient.getMessageDetail(account.token, messageId);
      } else {
        detail = await MockClient.getMessageDetail(account.address, messageId);
      }

      detail.seen = true;
      // Save into permanent local storage
      StorageManager.setCachedMessageDetail(account.address, detail);
      StorageManager.markMessageSeen(account.address, messageId);
      return detail;
    } catch (err) {
      console.warn('Failed to fetch remote message detail, checking fallback:', err);

      // 3. Fallback: If remote failed (e.g. server deleted message), check cached detail or build from summary
      if (cachedDetail) {
        return cachedDetail;
      }

      const summaryList = StorageManager.getCachedMessages(account.address);
      const summary = summaryList.find((m) => m.id === messageId);
      if (summary) {
        const fallbackDetail: DetailedMailMessage = {
          ...summary,
          seen: true,
          text: summary.intro || summary.subject || '',
          html: summary.intro ? [`<p>${escapeHtml(summary.intro)}</p>`] : [`<p>${escapeHtml(summary.subject)}</p>`],
          attachments: [],
        };
        StorageManager.setCachedMessageDetail(account.address, fallbackDetail);
        StorageManager.markMessageSeen(account.address, messageId);
        return fallbackDetail;
      }

      throw err;
    }
  }

  /**
   * Deletes a message from the mailbox and localStorage
   */
  static async deleteMessage(account: MailAccount, messageId: string): Promise<boolean> {
    try {
      if (account.provider === 'mailtm' && account.token) {
        await MailTmClient.deleteMessage(account.token, messageId, account.apiBase);
      } else if (account.provider === 'inboxes') {
        await InboxesClient.deleteMessage(messageId);
      } else if (account.provider === 'guerrilla' && account.token) {
        await GuerrillaMailClient.deleteMessage(account.token, messageId);
      } else if (account.provider === 'mock') {
        await MockClient.deleteMessage(account.address, messageId);
      }
    } catch (err) {
      console.warn('Remote delete failed, proceeding with local removal:', err);
    }

    // Always remove from local storage cache
    StorageManager.removeCachedMessage(account.address, messageId);
    return true;
  }

  /**
   * Deletes the active mailbox entirely and generates a fresh one
   */
  static async deleteCurrentAccount(account: MailAccount): Promise<MailAccount> {
    StorageManager.removeSavedAccount(account.address);
    return this.getOrCreateAccount(true);
  }

  /**
   * Sends a simulated verification email (useful for instant user testing)
   */
  static sendTestEmail(account: MailAccount, type: MockSampleType = 'github'): DetailedMailMessage {
    return MockClient.sendTestVerificationEmail(account.address, type);
  }

  /**
   * 1secmail's public API was shut down — legacy stored accounts are migrated
   * to a fresh live provider instead of silently serving stale cache as mock.
   */
  private static async migrateSecmailAccount(stored: MailAccount): Promise<MailAccount | null> {
    try {
      const migrated = await this.getOrCreateAccount(true);
      const i18n = typeof window !== 'undefined' ? (window as any).__TEMPO_I18N__ : undefined;
      const template =
        i18n?.toasts?.legacyInboxGone ||
        'Your old 1secmail inbox ({address}) is no longer supported; created a fresh inbox instead.';
      window.dispatchEvent(
        new CustomEvent('tempomail:toast', {
          detail: {
            message: template.replace('{address}', stored.address),
            type: 'error',
            duration: 6000,
          },
        })
      );
      return migrated;
    } catch {
      return null;
    }
  }
}
