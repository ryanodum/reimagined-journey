'use client';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Alert, Feedback } from './ui';
import { graph, message } from '../lib/staff';
import './terminal-settings.css';
interface Device {
  deviceId: string;
  memberName: string;
  platform: string;
  deviceActive: boolean;
  mode: 'tap' | 'reader' | null;
  model: string | null;
  osVersion: string | null;
  nfc: boolean | null;
  approved: boolean;
  gatewayId: string | null;
  locationRef: string | null;
  readerRef: string | null;
  revision: number;
  pending: boolean;
}
interface Gateway {
  id: string;
  country: string;
  simulation: boolean;
  suggestedLocation: string | null;
  suggestedReader: string | null;
}
interface Workspace {
  gateway: Gateway | null;
  devices: Device[];
}
const fields =
  'deviceId memberName platform deviceActive mode model osVersion nfc approved gatewayId locationRef readerRef revision pending';
const query =
  'query{terminalEnrollments{gateway{id country simulation suggestedLocation suggestedReader}devices{' +
  fields +
  '}}}';
function label(d: Device) {
  return d.memberName + ' · ' + d.platform.toUpperCase() + ' · ' + d.deviceId.slice(0, 8);
}
export function TerminalSettings() {
  const [data, setData] = useState<Workspace | null>(null),
    [selected, setSelected] = useState(''),
    [mode, setMode] = useState<'tap' | 'reader'>('tap');
  const [model, setModel] = useState(''),
    [os, setOs] = useState(''),
    [nfc, setNfc] = useState(false),
    [location, setLocation] = useState(''),
    [reader, setReader] = useState('');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const command = useRef<{ key: string; id: string } | null>(null);
  useEffect(() => {
    let active = true;
    graph<{ terminalEnrollments: Workspace }>(query)
      .then((r) => {
        if (active) {
          setData(r.terminalEnrollments);
          setSelected(r.terminalEnrollments.devices[0]?.deviceId ?? '');
        }
      })
      .catch((e) => {
        if (active) setError(message(e));
      });
    return () => {
      active = false;
    };
  }, []);
  const device = data?.devices.find((d) => d.deviceId === selected),
    gateway = data?.gateway;
  useEffect(() => {
    setMode(device?.mode ?? 'tap');
    setModel(device?.model ?? '');
    setOs(device?.osVersion ?? '');
    setNfc(device?.nfc ?? false);
    setLocation(device?.locationRef ?? gateway?.suggestedLocation ?? '');
    setReader(device?.readerRef ?? gateway?.suggestedReader ?? '');
  }, [device, gateway]);
  async function change(revoke: boolean) {
    if (!device) return;
    setError('');
    setNotice('');
    setBusy(true);
    const base = { deviceId: device.deviceId, expectedRevision: device.revision };
    const body = revoke
      ? base
      : {
          ...base,
          mode,
          model,
          osVersion: os,
          nfc,
          locationRef: location,
          readerRef: mode === 'reader' ? reader : null,
        };
    const key = JSON.stringify([revoke, body]);
    if (command.current?.key !== key) command.current = { key, id: crypto.randomUUID() };
    const op = revoke ? 'revokeTerminalEnrollment' : 'saveTerminalEnrollment',
      type = revoke ? 'RevokeTerminalEnrollmentInput' : 'TerminalEnrollmentInput';
    try {
      const r = await graph<Record<string, Device>>(
        'mutation($input:' + type + '!){' + op + '(input:$input){' + fields + '}}',
        { input: { ...body, commandId: command.current.id } },
      );
      setData((w) =>
        w ? { ...w, devices: w.devices.map((d) => (d.deviceId === device.deviceId ? r[op] : d)) } : null,
      );
      setNotice(revoke ? 'Terminal approval revoked.' : 'Merchant verified and terminal approved.');
      command.current = null;
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    void change(false);
  }
  const inactive = !!device && !device.deviceActive,
    locked = busy || !!device?.pending;
  return (
    <section className="terminal-settings">
      <header>
        <h1>Field terminals</h1>
        <p>Approve registered field devices for on-site payments.</p>
      </header>
      <Alert>{error}</Alert>
      <Feedback>{notice}</Feedback>
      {!data && !error && <p role="status">Loading field devices…</p>}
      {data && !gateway && <p>Connect an active Stripe merchant to enroll a terminal.</p>}
      {data && !data.devices.length && <p>Open the field schedule online on a crew device to register it.</p>}
      {!!data?.devices.length && (
        <form onSubmit={submit}>
          <label>
            Registered device
            <select
              aria-label="Registered device"
              value={selected}
              onChange={(e) => {
                setSelected(e.target.value);
                setError('');
                setNotice('');
              }}
            >
              {data.devices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {label(d)}
                </option>
              ))}
            </select>
          </label>
          {device && (
            <>
              <p className="te-status">
                {inactive
                  ? 'Inactive device or team member'
                  : device.approved && device.gatewayId === gateway?.id
                    ? 'Approved for collection'
                    : 'Awaiting approval'}
              </p>
              {device.pending && (
                <p>Finish or reconcile this device’s pending collection before changing its enrollment.</p>
              )}
              <fieldset disabled={!gateway || inactive || locked}>
                <legend>Device and merchant</legend>
                <div className="te-grid">
                  <label>
                    Collection mode
                    <select
                      aria-label="Collection mode"
                      value={mode}
                      onChange={(e) => setMode(e.target.value as 'tap' | 'reader')}
                    >
                      <option value="tap">Tap to Pay</option>
                      {gateway?.country === 'US' && <option value="reader">Physical card reader</option>}
                    </select>
                  </label>
                  <label>
                    Device model
                    <input
                      required
                      maxLength={100}
                      autoComplete="off"
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                    />
                  </label>
                  <label>
                    Operating system version
                    <input
                      required
                      placeholder="16.4"
                      pattern="[0-9]{1,3}(\.[0-9]{1,4}){0,3}"
                      value={os}
                      onChange={(e) => setOs(e.target.value)}
                    />
                  </label>
                  <label className="te-check">
                    <input type="checkbox" checked={nfc} onChange={(e) => setNfc(e.target.checked)} />
                    NFC enabled
                  </label>
                  <label>
                    Terminal location ID
                    <input
                      required
                      value={location}
                      autoComplete="off"
                      onChange={(e) => setLocation(e.target.value)}
                    />
                  </label>
                  {mode === 'reader' && (
                    <label>
                      Reader ID
                      <input
                        required
                        value={reader}
                        autoComplete="off"
                        onChange={(e) => setReader(e.target.value)}
                      />
                    </label>
                  )}
                </div>
                {gateway?.simulation && (
                  <small>Local simulator references are supplied for this merchant.</small>
                )}
                <button className="primary" disabled={!gateway || inactive || locked}>
                  Verify and approve device
                </button>
              </fieldset>
              {device.approved && (
                <button
                  type="button"
                  className="secondary"
                  disabled={locked}
                  onClick={() => void change(true)}
                >
                  Revoke approval
                </button>
              )}
            </>
          )}
        </form>
      )}
    </section>
  );
}
