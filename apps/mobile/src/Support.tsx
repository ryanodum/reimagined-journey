import { useEffect, useState } from 'react';
import { FieldText as Text } from './FieldText';
import { Linking, View } from 'react-native';
import { supportGuides, type SupportTopic } from '../../../packages/domains/src/support-guides';
import { Button, Input, Notice, s } from './ui';
import { t } from './locale';
import { graph, describe } from './transport';
type Case = { id: string; summary: string; status: string };
type Desk = { phone: string | null; email: string | null; live: boolean; hours: string; cases: Case[] };
type Detail = { messages: { author: string; body: string }[] };
export function MobileSupport() {
  const [desk, setDesk] = useState<Desk | null>(null),
    [issue, setIssue] = useState(''),
    [error, setError] = useState(''),
    [active, setActive] = useState<Case | null>(null),
    [detail, setDetail] = useState<Detail | null>(null),
    [topic, setTopic] = useState<SupportTopic | null>(null),
    [busy, setBusy] = useState(false);
  async function load() {
    setDesk((await graph<{ supportAvailability: Desk }>('{supportAvailability}')).supportAvailability);
  }
  async function casePage(target: Case) {
    const r = await graph<{ supportCase: Detail }>('query($id:ID!){supportCase(id:$id)}', { id: target.id });
    setActive(target);
    setDetail(r.supportCase);
  }
  useEffect(() => {
    void load().catch((e) => setError(describe(e)));
  }, []);
  async function action(fn: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }
  if (topic) {
    const g = supportGuides[topic];
    return (
      <View style={s.stack}>
        <Button variant="text" onPress={() => setTopic(null)}>
          {t('Back to support')}
        </Button>
        <Text accessibilityRole="header" style={s.h1}>
          {t(g.heading)}
        </Text>
        {g.steps.map((x, i) => (
          <Text key={x}>
            {i + 1}. {t(x)}
          </Text>
        ))}
      </View>
    );
  }
  return (
    <View style={s.stack}>
      <Text accessibilityRole="header" style={s.h1}>
        {t('Customer support')}
      </Text>
      <Notice text={error} error />
      {desk && (
        <>
          <Text>
            {t(desk.live ? 'Live support is open' : 'Live support is closed')} · {t(desk.hours)}
          </Text>
          {desk.phone && (
            <Button
              variant="text"
              onPress={() =>
                void action(async () => {
                  await Linking.openURL('tel:' + desk.phone);
                })
              }
            >
              {t('Call support')}
            </Button>
          )}
          {desk.email && (
            <Button
              variant="text"
              onPress={() =>
                void action(async () => {
                  await Linking.openURL('mailto:' + desk.email);
                })
              }
            >
              {t('Email support')}
            </Button>
          )}
          {active ? (
            <>
              <Button
                variant="text"
                onPress={() => {
                  setActive(null);
                  setDetail(null);
                  setIssue('');
                }}
              >
                {t('Back to support')}
              </Button>
              <Text accessibilityRole="header">{active.summary}</Text>
              {detail?.messages.map((m, i) => (
                <Text key={i}>
                  {t(m.author)} · {m.body}
                </Text>
              ))}
              <Input label={t('Reply to support')} value={issue} onChangeText={setIssue} />
              <Button
                disabled={busy || !issue.trim()}
                onPress={() =>
                  void action(async () => {
                    await graph('mutation($id:ID!,$body:String!){messageSupportCase(id:$id,body:$body)}', {
                      id: active.id,
                      body: issue,
                    });
                    setIssue('');
                    await casePage(active);
                  })
                }
              >
                {t('Send reply')}
              </Button>
              <Button variant="text" onPress={() => void action(() => casePage(active))}>
                {t('Refresh case')}
              </Button>
            </>
          ) : (
            <>
              <Input label={t('Case summary')} value={issue} onChangeText={setIssue} />
              <Button
                disabled={busy || !issue.trim()}
                onPress={() =>
                  void action(async () => {
                    const r = await graph<{ openSupportCase: Case }>(
                      'mutation($i:SupportCaseInput!){openSupportCase(input:$i)}',
                      { i: { summary: issue, queue: 'standard', channel: 'chat' } },
                    );
                    setIssue('');
                    await load();
                    await casePage({ ...r.openSupportCase, summary: issue });
                  })
                }
              >
                {t('Open support case')}
              </Button>
              {desk.cases.map((c) => (
                <Button key={c.id} variant="text" onPress={() => void action(() => casePage(c))}>
                  {c.summary}
                </Button>
              ))}
              <Text accessibilityRole="header">{t('Help guides')}</Text>
              {(Object.keys(supportGuides) as SupportTopic[]).map((k) => (
                <Button key={k} variant="text" onPress={() => setTopic(k)}>
                  {t(supportGuides[k].title)}
                </Button>
              ))}
            </>
          )}
        </>
      )}
    </View>
  );
}
