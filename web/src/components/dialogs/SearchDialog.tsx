import { useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { CornerUpLeft, Download, Loader2, Search } from 'lucide-react';
import { downloadRoomExport } from '@/lib/api';
import { useSessionStore } from '@/stores/session';
import { useChatStore } from '@/stores/chat';
import { useUiStore } from '@/stores/ui';
import { Avatar } from '@/components/Avatar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { formatDateTime } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { log } from '@/lib/logger';
import type { ChatMessage } from '@/lib/types';

interface SearchDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  roomId: string | null;
}

/** 房间消息搜索 + 聊天记录导出 */
export function SearchDialog({ open, onOpenChange, roomId }: SearchDialogProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<ChatMessage[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchMessages = useChatStore((s) => s.searchMessages);
  const jumpToMessage = useChatStore((s) => s.jumpToMessage);
  const members = useChatStore((s) => (roomId ? (s.members[roomId] ?? []) : []));
  const pushToast = useUiStore((s) => s.pushToast);
  const server = useSessionStore((s) => s.server);
  const opener = useRef<HTMLElement | null>(null);

  const room = useChatStore((s) => s.rooms.find((r) => r.id === roomId));
  const memberByTag = useMemo(() => new Map(members.map((m) => [m.tag, m])), [members]);

  useEffect(() => {
    if (!open || !roomId) return;
    const trimmed = query.trim();
    setError(null);
    setHits(null);
    if (!trimmed) {
      setBusy(false);
      return;
    }
    let active = true;
    setBusy(true);
    const timer = window.setTimeout(() => {
      searchMessages(roomId, trimmed)
        .then((list) => { if (active) setHits(list); })
        .catch((err: unknown) => {
          if (!active) return;
          setHits([]);
          setError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => { if (active) setBusy(false); });
    }, 280);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [open, roomId, query, searchMessages]);

  if (!open || !roomId) return null;

  const onJump = async (message: ChatMessage) => {
    try {
      await jumpToMessage(roomId, message.id);
      onOpenChange(false);
      log.action('搜索定位消息', String(message.id));
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const download = (format: 'md' | 'json') => {
    downloadRoomExport(server, roomId, room?.name ?? roomId, format, {
      search: query.trim() || undefined,
      limit: 5000,
    });
    pushToast(
      query.trim()
        ? t('dialog.search.exported', { q: query.trim() })
        : t('dialog.search.exportStarted'),
      'success',
    );
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
      <Dialog.Content
        aria-describedby={undefined}
        className="fixed left-1/2 top-[8vh] z-50 flex max-h-[76vh] w-[calc(100%-2rem)] max-w-2xl -translate-x-1/2 flex-col overflow-hidden rounded-xl border bg-background shadow-xl"
        onOpenAutoFocus={() => {
          opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          opener.current?.focus();
        }}
      >
        <Dialog.Title className="sr-only">{t('chat.searchTitle')}</Dialog.Title>
        <div className="flex items-center gap-2 border-b px-3 py-2.5">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
          <Input
            aria-label={t('chat.searchTitle')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('dialog.search.placeholder', { room: room?.name ?? t('dialog.search.thisRoom') })}
            className="min-w-0 border-0 px-1 shadow-none"
          />
          {busy && <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" />}
          <Button variant="ghost" size="sm" className="h-7 shrink-0 px-2 text-xs" onClick={() => onOpenChange(false)}>
            Esc
          </Button>
        </div>

        <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto p-2" aria-live="polite" aria-busy={busy}>
          {error && <p className="p-4 text-sm text-destructive">{error}</p>}
          {!error && !busy && hits === null && (
            <p className="p-4 text-sm text-muted-foreground">{t('dialog.search.hint')}</p>
          )}
          {!error && hits?.length === 0 && !busy && (
            <p className="p-4 text-sm text-muted-foreground">{t('dialog.search.noMatch', { q: query.trim() })}</p>
          )}
          {hits?.map((message) => {
            const member = memberByTag.get(message.senderTag);
            return (
              <div key={message.id} className="mb-1.5 rounded-lg border bg-card p-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  {member ? (
                    <Avatar member={member} size="sm" />
                  ) : (
                    <span className="text-sm">{message.senderKind === 'system' ? '⚙️' : '💬'}</span>
                  )}
                  <span className="truncate text-xs font-medium">{message.senderNickname}</span>
                  <span className="text-[11px] text-muted-foreground">{formatDateTime(message.createdAt)}</span>
                  <span className="ml-auto font-mono text-[10px] text-muted-foreground">#{message.id}</span>
                  <Button variant="ghost" size="sm" className="h-6 px-1.5 text-[11px]" onClick={() => void onJump(message)}>
                    <CornerUpLeft className="mr-0.5 h-3 w-3" />
                    {t('dialog.search.jump')}
                  </Button>
                </div>
                <p className="mt-1.5 line-clamp-4 whitespace-pre-wrap [overflow-wrap:anywhere] text-sm">{message.text}</p>
              </div>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t px-3 py-2 text-xs text-muted-foreground">
          <span>{t('dialog.search.exportLabel')}</span>
          <Button variant="outline" size="sm" className="h-7 px-2 text-xs" onClick={() => download('md')}>
            <Download className="mr-1 h-3 w-3" />
            Markdown
          </Button>
          <Button variant="outline" size="sm" className="h-7 px-2 text-xs" onClick={() => download('json')}>
            <Download className="mr-1 h-3 w-3" />
            JSON
          </Button>
          <span className="ml-auto">
            {query.trim() ? t('dialog.search.exportFiltered') : t('dialog.search.exportLimit')}
          </span>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
