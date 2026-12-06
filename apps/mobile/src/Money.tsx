import { useEffect, useState } from 'react';
import { FieldText as Text } from './FieldText';
import { View, TextInput, Switch } from 'react-native';
import * as Crypto from 'expo-crypto';
import { Button, Heading, s } from './ui';
import { graph, describe } from './transport';
import {formatMinorMoney} from './locale-text';
import { useLanguage } from './locale';

interface Card {
  id: string;
  lastFour: string;
  dailyMinor: string;
  monthlyMinor: string;
  atmMinor: string;
  allowedCategories: string[];
  frozen: boolean;
}
interface Dashboard {
  treasury: { id: string; balanceMinor: string; availableMinor: string }[];
  destinations: { id: string; accountId: string; name: string }[];
  cardholders: { id: string; name: string }[];
  cards: Card[];
  transfers: { id: string; amountMinor: string; state: string }[];
}
const dollar = (minor: string) => {
  const x = BigInt(minor);
  return (x / 100n).toString() + '.' + String(x % 100n).padStart(2, '0');
};
function minor(value: string) {
  const m = /^(\d{1,16})(?:[.,](\d{1,2}))?$/.exec(value);
  if (!m) throw Error('USD');
  return (BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'))).toString();
}
export function MoneyScreen() {
  const { language } = useLanguage(),
    tr = (en: string, es: string) => (language === 'es' ? es : en);
  const [home, setHome] = useState<Dashboard>(),
    [bank, setBank] = useState(''),
    [amount, setAmount] = useState(''),
    [password, setPassword] = useState(''),
    [card, setCard] = useState<Card>(),
    [notice, setNotice] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [balancesStale, setBalancesStale] = useState(false),
    [transferKey, setTransferKey] = useState(''),
    [cardKey, setCardKey] = useState(''),
    [holder, setHolder] = useState(''),
    [issueKey, setIssueKey] = useState('');
  async function load() {
    const v = (await graph<{ moneyServicesWorkspace: Dashboard }>('{moneyServicesWorkspace}'))
      .moneyServicesWorkspace;
    setHome(v);
    setHolder((p) => (v.cardholders.some((h) => h.id === p) ? p : (v.cardholders[0]?.id ?? '')));
    setBank((prev) => (v.destinations.some((d) => d.id === prev) ? prev : (v.destinations[0]?.id ?? '')));
    setCard((prev) => (prev ? v.cards.find((x) => x.id === prev.id) : v.cards[0]));
  }
  async function refreshAccount() {
    try {
      await load();
      setError('');
      setBalancesStale(false);
    } catch {
      setBalancesStale(true);
      setError(tr('Account balances could not be refreshed.', 'No se pudieron actualizar los saldos de la cuenta.'));
    }
  }
  useEffect(() => {
    load().catch((e) => setError(describe(e)));
  }, []);
  async function change(type: 'card' | 'transfer') {
    if (!home || !password || busy || balancesStale) return;
    setBusy(true);
    setNotice('');
    setError('');
    try {
      if (type === 'card' && card) {
        const key = cardKey || Crypto.randomUUID();
        setCardKey(key);
        await graph('mutation($i:SpendControls!){setSpendCardControls(input:$i)}', {
          i: {
            commandId: key,
            cardId: card.id,
            dailyMinor: card.dailyMinor,
            monthlyMinor: card.monthlyMinor,
            atmMinor: card.atmMinor,
            allowedCategories: card.allowedCategories,
            frozen: card.frozen,
            password,
          },
        });
        setCardKey('');
      } else {
        const d = home.destinations.find((x) => x.id === bank);
        if (!d) throw Error(tr('Choose a verified bank.', 'Elige un banco verificado.'));
        const key = transferKey || Crypto.randomUUID();
        setTransferKey(key);
        await graph('mutation($i:TreasuryTransfer!){requestTreasuryTransfer(input:$i)}', {
          i: {
            commandId: key,
            accountId: d.accountId,
            destinationId: d.id,
            amountMinor: minor(amount),
            password,
          },
        });
        setAmount('');
        setTransferKey('');
      }
      setPassword('');
      setNotice(
        type === 'card'
          ? tr('Card controls saved.', 'Controles guardados.')
          : tr('Transfer requested.', 'Transferencia solicitada.')
      );
      await refreshAccount();
    } catch (e) {
      setError(
        e instanceof Error && e.message === 'USD'
          ? tr(
              'Enter a dollar amount with up to two decimal places.',
              'Introduce un monto con hasta dos decimales.'
            )
          : describe(e)
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: 12 }}>
      <Heading>{tr('Money', 'Dinero')}</Heading>
      {error && <Text accessibilityRole="alert">{error}</Text>}
      {!!notice && <Text>{notice}</Text>}
      {!home ? (
        <Text>{tr('Loading account…', 'Cargando cuenta…')}</Text>
      ) : (
        <>
          {home.treasury.map((a) => (
            <View key={a.id}>
              <Heading small>{tr('Business account', 'Cuenta comercial')}</Heading>
              <Text>
                {tr('Balance', 'Saldo')} {formatMinorMoney(a.balanceMinor,'USD',language)}
              </Text>
              <Text>
                {tr('Available', 'Disponible')} {formatMinorMoney(a.availableMinor,'USD',language)}
              </Text>
            </View>
          ))}
          {!!home.destinations.length && (
            <>
              <Heading small>{tr('Bank transfer', 'Transferencia bancaria')}</Heading>
              {home.destinations.map((d) => (
                <Button
                  key={d.id}
                  variant={d.id === bank ? 'primary' : 'text'}
                  onPress={() => {
                    setBank(d.id);
                    setTransferKey('');
                  }}
                >
                  {d.name}
                </Button>
              ))}
              <Text>{tr('Transfer amount (USD)', 'Monto de la transferencia (USD)')}</Text>
              <TextInput
                accessibilityLabel={tr('Transfer amount', 'Monto de la transferencia')}
                inputMode="decimal"
                value={amount}
                onChangeText={(v) => {
                  setAmount(v);
                  setTransferKey('');
                }}
                style={s.input}
              />
            </>
          )}
          <Text>{tr('Owner password', 'Contraseña del propietario')}</Text>
          <TextInput
            accessibilityLabel={tr('Owner password', 'Contraseña del propietario')}
            secureTextEntry
            value={password}
            onChangeText={setPassword}
            style={s.input}
          />
          {!!home.destinations.length && (
            <Button disabled={balancesStale || busy || !amount || !password} onPress={() => change('transfer')}>
              {tr('Request transfer', 'Solicitar transferencia')}
            </Button>
          )}
          {!!home.cardholders.length && (
            <>
              <Heading small>{tr('Issue physical card', 'Emitir tarjeta física')}</Heading>
              {home.cardholders.map((h) => (
                <Button
                  key={h.id}
                  variant={h.id === holder ? 'primary' : 'text'}
                  onPress={() => {
                    setHolder(h.id);
                    setIssueKey('');
                  }}
                >
                  {h.name}
                </Button>
              ))}
              <Button
                disabled={balancesStale || busy || !holder || !password}
                onPress={async () => {
                  setBusy(true);
                  setNotice('');
                  setError('');
                  const commandId = issueKey || Crypto.randomUUID();
                  setIssueKey(commandId);
                  try {
                    await graph('mutation($i:SpendIssue!){issueSpendCard(input:$i)}', {
                      i: { commandId, cardholderId: holder, password },
                    });
                    setIssueKey('');
                    setPassword('');
                    setNotice(tr('Physical card requested.', 'Tarjeta física solicitada.'));
                    await refreshAccount();
                  } catch (e) {
                    setError(describe(e));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {tr('Request physical card', 'Solicitar tarjeta física')}
              </Button>
            </>
          )}
          {!!home.cards.length && <Heading small>{tr('Spend cards', 'Tarjetas comerciales')}</Heading>}
          {home.cards.map((x) => (
            <Button
              key={x.id}
              variant={x.id === card?.id ? 'primary' : 'text'}
              onPress={() => {
                setCard({ ...x });
                setCardKey('');
              }}
            >
              {tr('Card ending in', 'Tarjeta terminada en') + ' ' + x.lastFour}
            </Button>
          ))}
          {card && (
            <>
              <Text>{tr('Freeze card', 'Bloquear tarjeta')}</Text>
              <Switch
                accessibilityLabel={tr('Freeze card', 'Bloquear tarjeta')}
                value={card.frozen}
                onValueChange={(frozen) => {
                  setCard({ ...card, frozen });
                  setCardKey('');
                }}
              />
              {(
                [
                  ['dailyMinor', tr('Daily limit', 'Límite diario')],
                  ['monthlyMinor', tr('Monthly limit', 'Límite mensual')],
                  ['atmMinor', tr('ATM daily limit', 'Límite diario de cajero')],
                ] as const
              ).map(([k, label]) => (
                <View key={card.id + k}>
                  <Text>{label} (USD)</Text>
                  <TextInput
                    accessibilityLabel={label}
                    style={s.input}
                    inputMode="decimal"
                    defaultValue={dollar(card[k])}
                    onChangeText={(x) => {
                      try {
                        setCard({ ...card, [k]: minor(x) });
                        setError('');
                      } catch {
                        setCard({ ...card, [k]: '' });
                        setError(tr('Invalid dollar amount.', 'Monto inválido.'));
                      }
                      setCardKey('');
                    }}
                  />
                </View>
              ))}
              <Text>
                {tr(
                  'Allowed merchant categories (comma-separated)',
                  'Categorías permitidas (separadas por comas)'
                )}
              </Text>
              <TextInput
                accessibilityLabel={tr('Allowed categories', 'Categorías permitidas')}
                style={s.input}
                defaultValue={card.allowedCategories.join(', ')}
                onChangeText={(v) => {
                  setCard({
                    ...card,
                    allowedCategories: v
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean),
                  });
                  setCardKey('');
                }}
              />
              <Button
                disabled={balancesStale || !password || busy || !card.dailyMinor || !card.monthlyMinor || !card.atmMinor}
                onPress={() => change('card')}
              >
                {tr('Save controls', 'Guardar controles')}
              </Button>
            </>
          )}
          {!!home.transfers.length && <Heading small>{tr('Transfers', 'Transferencias')}</Heading>}
          {home.transfers.map((x) => (
            <Text key={x.id}>
              {formatMinorMoney(x.amountMinor,'USD',language)} ·{' '}
              {language === 'es'
                ? ((
                    {
                      pending: 'Pendiente',
                      settled: 'Liquidada',
                      failed: 'Fallida',
                      returned: 'Devuelta',
                    } as Record<string, string>
                  )[x.state] ?? x.state)
                : x.state}
            </Text>
          ))}
          <Button variant="text" disabled={busy} onPress={() => void refreshAccount()}>
            {tr('Refresh account', 'Actualizar cuenta')}
          </Button>
        </>
      )}
    </View>
  );
}
