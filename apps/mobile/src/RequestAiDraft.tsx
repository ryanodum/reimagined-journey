import { useEffect, useRef, useState } from 'react';
import { FieldText as Text } from './FieldText';
import { View } from 'react-native';
import { graph, describe } from './transport';
import { reusableCommand } from './quotes';
import { t } from './locale';
import { Button, Heading, Input, Notice, s } from './ui';
type Entry = { id: string; summary: string; status: string; propertyId: string | null };
export function RequestAiDraft({ open }: { open: (id: string) => void }) {
  const [allowed, setAllowed] = useState(false),
    [expanded, setExpanded] = useState(false),
    [busy, setBusy] = useState(false),
    [rows, setRows] = useState<Entry[]>([]),
    [cursor, setCursor] = useState<string | null>(null),
    [query, setQuery] = useState(''),
    [error, setError] = useState(''),
    command = useRef(reusableCommand());
  useEffect(() => {
    let active = true;
    graph<{ requestAiDraftAccess: boolean }>('query{requestAiDraftAccess}')
      .then((r) => {
        if (active) setAllowed(r.requestAiDraftAccess);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  async function next(after: string | null) {
    setBusy(true);
    setError('');
    try {
      const response = await graph<{ intakeRequests: Entry[] }>(
        'query($after:ID){intakeRequests(limit:25,afterId:$after){id summary status propertyId}}',
        { after }
      );
      const list = response.intakeRequests;
      setCursor(list.length === 25 ? list[24].id : null);
      setRows((old) => (after ? [...old, ...list] : list));
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }
  async function draft(requestId: string) {
    setBusy(true);
    setError('');
    try {
      const r = await graph<{ draftQuoteFromRequest: { quoteId: string } }>(
        'mutation($i:RequestAiDraftInput!){draftQuoteFromRequest(input:$i){quoteId}}',
        { i: { commandId: command.current(requestId), requestId } }
      );
      open(r.draftQuoteFromRequest.quoteId);
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }
  if (!allowed) return null;
  return (
    <View style={s.section}>
      <Button
        onPress={() => {
          setExpanded(!expanded);
          if (!expanded && !rows.length) void next(null);
        }}
      >
        {expanded ? t('Close intake drafts') : t('Draft a quote from intake')}
      </Button>
      {expanded && (
        <>
          <Heading>{t('Requests for quote review')}</Heading>
          <Input label={t('Filter request summaries')} value={query} onChangeText={setQuery} />
          <Notice text={error} error />
          {rows
            .filter(
              (r) =>
                r.propertyId &&
                !['converted', 'archived', 'declined'].includes(r.status) &&
                r.summary.toLocaleLowerCase().includes(query.toLocaleLowerCase())
            )
            .map((r) => (
              <View key={r.id} style={s.line}>
                <Text style={s.strong}>{r.summary}</Text>
                <Button disabled={busy} onPress={() => draft(r.id)}>
                  {t('Draft quote for review')}
                </Button>
              </View>
            ))}
          {cursor && (
            <Button disabled={busy} onPress={() => next(cursor)}>
              {t('Load more requests')}
            </Button>
          )}
        </>
      )}
    </View>
  );
}
