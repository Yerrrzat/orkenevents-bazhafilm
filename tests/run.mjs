import { SCREENINGS as SCR } from '../netlify/functions/lib/halls.mjs';
// Local tests: real Postgres engine in memory (PGlite) + the real receipt reader.
// Run: npm test            (optional: RECEIPT=/path/to/real-receipt.jpg npm test)
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { useDb, migrate, q } from '../netlify/functions/lib/db.mjs';
import * as core from '../netlify/functions/lib/core.mjs';
import { readReceipt } from '../netlify/functions/lib/receipt.mjs';

const pg = new PGlite();
useDb({ query: async (t, p = []) => (await pg.query(t, p)).rows, tx: (st) => pg.transaction(async (x) => { const out = []; for (const [t, p = []] of st) out.push((await x.query(t, p)).rows); return out; }) });
await migrate();

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra ? '  → ' + extra : '')); };
const code = async (f) => { try { await f(); return 'OK'; } catch (e) { return e.code || String(e.message); } };
const T0 = Date.UTC(2026, 10, 15, 15, 10);                    // 20:10 Astana
const base = (o = {}) => ({ idem: 'idem-' + Math.random().toString(36).slice(2) + 'xxxx', scrId: 'scr1', seatIds: ['h1r2s5'], name: 'Тест Тестов', phone: '8 701 123 45 67', email: 'buyer@example.com', offer: true, pd: true, ...o });
// fake receipt reader for rule tests (the real one is tested separately below)
const fake = (r) => async () => ({ number: '111111111111111111', amount: 2000, paidAt: T0 + 60000, paidAtText: 'x', recipientOk: true, sender: 'A', success: true, failedWord: false, text: '', ...r });
const IMG = 'data:image/jpeg;base64,AAAA';

ok('sales closed by default', (await code(() => core.createOrder(base(), T0, '1'))) === 'SALES_CLOSED');
{ const d = (await core.publicState(T0)).hallsHidden;
  ok('Astana halls hidden, Almaty halls (Зал 2, Зал 3) shown by default', d.scr1 && d.scr2 && d.scr3 && d.scr4 && d.scr5 && !d.scr6 && !d.scr7, JSON.stringify(d));
  const st = await core.publicState(T0);
  ok('Almaty: 28.11.2026 17:00, 2 000 ₸, halls open', st.startsAt === '2026-11-28T17:00' && st.price === 2000 && st.hallsOpen.scr6 && st.hallsOpen.scr7 && SCR.scr6.seats.size === 126 && SCR.scr7.seats.size === 140 && SCR.scr6.hall === 2 && SCR.scr7.hall === 3, JSON.stringify([st.startsAt, SCR.scr6.hall, SCR.scr7.hall])); }
// the hall logic below is tested with every hall visible
await core.saveSettings({ salesOpen: true, hallsHidden: { scr1: false, scr2: false, scr3: false, scr4: false, scr5: false } }, 'test', T0);
ok('hall 4 closed', (await code(() => core.createOrder(base({ scrId: 'scr4', seatIds: ['h4r1s1'] }), T0, '1'))) === 'SALES_CLOSED');
ok('unknown seat refused', (await code(() => core.createOrder(base({ seatIds: ['h1r99s1'] }), T0, '1'))) === 'VALIDATION_ERROR');
ok('bad phone refused', (await code(() => core.createOrder(base({ phone: '123' }), T0, '1'))) === 'VALIDATION_ERROR');

const A = await core.createOrder(base({ idem: 'same-key-12345' }), T0, '1');
ok('order created, 15 min hold', A.status === 'PENDING_PAYMENT' && A.total === 2000 && A.holdExp === T0 + 15 * 60000 && A.customer.phone === '+77011234567');
ok('same idempotency key → same order', (await core.createOrder(base({ idem: 'same-key-12345' }), T0, '1')).id === A.id);
ok('second buyer cannot take the seat', (await code(() => core.createOrder(base({ phone: '87010000002' }), T0, '2'))) === 'SEATS_TAKEN');
ok('state shows held seat', (await core.publicState(T0)).taken.scr1.h1r2s5 === 'H');

// 30 buyers click the same free seat at the same moment → exactly one wins
const race = await Promise.all(Array.from({ length: 30 }, (_, i) => code(() => core.createOrder(base({ seatIds: ['h1r3s3', 'h1r3s4'], phone: '8701' + String(1000000 + i) }), T0, 'ip' + i))));
ok('race for one seat: exactly 1 winner of 30', race.filter((x) => x === 'OK').length === 1 && race.filter((x) => x === 'SEATS_TAKEN').length === 29, race.filter((x) => x === 'OK').length + ' ok');

ok('too many unpaid orders from one phone', (await (async () => { await core.createOrder(base({ seatIds: ['h1r4s1'] }), T0, '1'); await core.createOrder(base({ seatIds: ['h1r4s2'] }), T0, '1'); return code(() => core.createOrder(base({ seatIds: ['h1r4s3'] }), T0, '1')); })()) === 'TOO_MANY_ORDERS');

// receipts
let r = await core.submitReceipt(A.token, IMG, T0 + 120000, fake({ amount: 4000 }));
ok('wrong amount rejected', !r.ok && r.problems.includes('WRONG_AMOUNT') && r.order.status === 'PENDING_PAYMENT' && r.order.attempts === 1);
r = await core.submitReceipt(A.token, IMG, T0 + 120000, fake({ recipientOk: false }));
ok('wrong recipient rejected', !r.ok && r.problems.includes('WRONG_RECIPIENT'));
r = await core.submitReceipt(A.token, IMG, T0 + 120000, fake({ paidAt: T0 - 3600000 }));
ok('receipt older than the order rejected', !r.ok && r.problems.includes('TOO_OLD'));
r = await core.submitReceipt(A.token, IMG, T0 + 120000, fake({ number: null }));
ok('unreadable number rejected', !r.ok && r.problems.includes('NO_NUMBER'));
r = await core.submitReceipt(A.token, IMG, T0 + 120000, fake({}));
ok('good receipt → paid, 1 ticket', r.ok && r.order.status === 'PAID' && r.order.tickets.length === 1 && r.order.tickets[0].status === 'VALID');
ok('state shows sold seat', (await core.publicState(T0 + 120000)).taken.scr1.h1r2s5 === 'S');
ok('paid order cannot take another receipt', (await code(() => core.submitReceipt(A.token, IMG, T0 + 130000, fake({})))) === 'CONFLICT');

const B = await core.createOrder(base({ seatIds: ['h1r5s1'], phone: '87010000009' }), T0, '9');
r = await core.submitReceipt(B.token, IMG, T0 + 120000, fake({}));
ok('same receipt number on another order rejected', !r.ok && r.problems.includes('DUPLICATE') && r.order.status === 'PENDING_PAYMENT');

// manual review
ok('duplicate receipt cannot be sent to manual review', (await code(() => core.requestReview(B.token, T0 + 125000))) === 'DUPLICATE');
r = await core.submitReceipt(B.token, IMG, T0 + 126000, fake({ number: '555555555555555555', recipientOk: false }));
const rv = await core.requestReview(B.token, T0 + 130000);
ok('review requested: 24h hold', rv.review && rv.holdExp === T0 + 130000 + 24 * 3600000);
ok('no upload while in review', (await code(() => core.submitReceipt(B.token, IMG, T0 + 140000, fake({ number: '222222222222222222' })))) === 'IN_REVIEW');
let b2 = await core.adminAction({ orderId: B.id, action: 'rejectReview', note: 'Не тот получатель' }, 'admin', T0 + 150000);
ok('admin rejects review → buyer can retry', !b2.review && b2.status === 'PENDING_PAYMENT' && b2.lastReceipt.reason === 'Не тот получатель');
b2 = await core.adminAction({ orderId: B.id, action: 'approve' }, 'admin', T0 + 160000);
ok('admin approves manually → paid with ticket', b2.status === 'PAID' && b2.tickets.length === 1);

// reader unavailable or buyer asks for a human → picture is kept, order waits for the admin
const M1 = await core.createOrder(base({ seatIds: ['h3r1s1'], scrId: 'scr3', phone: '87010000020' }), T0, '20');
let m = await core.submitReceipt(M1.token, IMG, T0 + 1000, async () => { throw new Error('engine down'); });
ok('reader crash → order goes to manual review', !m.ok && m.review && m.order.review && m.order.holdExp === T0 + 1000 + 24 * 3600000);
const M2 = await core.createOrder(base({ seatIds: ['h3r1s2'], scrId: 'scr3', phone: '87010000021' }), T0, '21');
m = await core.submitReceipt(M2.token, IMG, T0 + 1000, fake({}), true);
ok('manual flag → review without reading', m.review && m.order.lastReceipt.status === 'REVIEW');
const M3 = await core.createOrder(base({ seatIds: ['h3r1s3'], scrId: 'scr3', phone: '87010000022' }), T0, '22');
ok('not an image → refused', (await code(() => core.submitReceipt(M3.token, 'hello', T0 + 1000, fake({})))) === 'BAD_IMAGE');
ok('admin approves manual review → ticket', (await core.adminAction({ orderId: M1.id, action: 'approve' }, 'admin', T0 + 5000)).tickets.length === 1);

// expiry
const C = await core.createOrder(base({ seatIds: ['h1r6s1', 'h1r6s2'], phone: '87010000010' }), T0, '10');
const late = T0 + 16 * 60000;
ok('receipt after hold ran out → HOLD_EXPIRED', (await code(() => core.submitReceipt(C.token, IMG, late, fake({ number: '333333333333333333', amount: 4000, paidAt: late })))) === 'HOLD_EXPIRED');
ok('expired seats are free again', !(await core.publicState(late)).taken.scr1?.h1r6s1 && (await core.getOrdersByTokens([C.token], late))[0].status === 'EXPIRED');
const D = await core.createOrder(base({ seatIds: ['h1r6s1'], phone: '87010000011' }), late, '11');
ok('admin cannot approve expired order whose seat was taken', (await code(() => core.adminAction({ orderId: C.id, action: 'approve' }, 'admin', late))) === 'SEATS_TAKEN');
ok('…and the other buyer keeps the seat, nothing half-sold', (await core.publicState(late)).taken.scr1.h1r6s1 === 'H' && !(await core.publicState(late)).taken.scr1.h1r6s2);
ok('buyer cancels unpaid order', (await core.cancelByCustomer(D.token, late)).status === 'CANCELLED' && !(await core.publicState(late)).taken.scr1?.h1r6s1);

// entrance
const tk = (await core.getOrdersByTokens([A.token], late))[0].tickets[0];
ok('ticket accepted once', (await core.validateTicket({ qr: 'BZ1.' + tk.token, scrId: 'scr1' }, 'staff', late)).res === 'ACCEPTED');
ok('second scan refused', (await core.validateTicket({ qr: 'BZ1.' + tk.token, scrId: 'scr1' }, 'staff', late)).res === 'ALREADY_USED');
ok('wrong hall detected', (await core.validateTicket({ qr: b2.tickets[0].number, scrId: 'scr2' }, 'staff', late)).res === 'WRONG_SCREENING');
ok('unknown code refused', (await core.validateTicket({ qr: 'BZ1.nope' }, 'staff', late)).res === 'INVALID_TOKEN');
const par = await Promise.all(Array.from({ length: 10 }, () => core.validateTicket({ qr: b2.tickets[0].number, scrId: 'scr1' }, 'staff', late)));
ok('10 scanners at once: exactly 1 accepts', par.filter((x) => x.res === 'ACCEPTED').length === 1);

// tickets already scanned at the entrance, then the order is cancelled → seats still return
{
  const t = late + 500000;
  const U1 = await core.createOrder({ idem: 'used-then-cancel', scrId: 'scr3', seatIds: ['h3r2s1', 'h3r2s2'], name: 'Скан Отмена', phone: '87017770001', email: 'buyer@example.com', offer: true, pd: true }, t, '9.9.9.9');
  const pd = await core.adminAction({ orderId: U1.id, action: 'approve' }, 'admin', t + 1000);
  const sc = await core.validateTicket({ qr: 'BZ1.' + pd.tickets[0].token }, 'staff', t + 2000);
  const cn = await core.adminAction({ orderId: U1.id, action: 'cancel' }, 'admin', t + 3000);
  const st = (await core.publicState(t + 3000)).taken.scr3 || {};
  ok('cancel after scan: both seats free, tickets dead', sc.res === 'ACCEPTED' && cn.status === 'CANCELLED' && cn.tickets.every((x) => x.status === 'CANCELLED') && !st.h3r2s1 && !st.h3r2s2, JSON.stringify([sc.res, cn.status, st]));
  const again = await core.validateTicket({ qr: 'BZ1.' + pd.tickets[0].token }, 'staff', t + 4000);
  ok('cancelled ticket is refused at the entrance', again.res !== 'ACCEPTED', again.res);
}
// receipt number wrapped onto a second line: its tail must not be taken for the amount
{
  const { parseReceipt } = await import('../netlify/functions/lib/receipt.mjs');
  const a = parseReceipt('Перевод успешно совершен\n\nӨркен М.\n\n№ квитанции 9098938 76336095\n864\n\nДата и время 16.11.2026 00:53\n');
  ok('wrapped number: joined, tail is not an amount', a.number === '909893876336095864' && a.amount === null, JSON.stringify([a.number, a.amount]));
  const b = parseReceipt('Перевод успешно совершен\n2 000 т\n\nӨркен М.\n\n№ квитанции 9098983016748923\n56\n\nДата и время 16.11.2026 01:11\n');
  ok('wrapped number with amount above', b.number === '909898301674892356' && b.amount === 2000, JSON.stringify([b.number, b.amount]));
}
// tickets by email
{
  const { useMailer } = await import('../netlify/functions/lib/mail.mjs');
  const t = late + 900000, box = [];
  let noMail = null; try { await core.createOrder({ idem: 'no-mail-order', scrId: 'scr3', seatIds: ['h3r4s1'], name: 'Без Почты', phone: '87017770009', offer: true, pd: true }, t, '9.9.9.8'); } catch (e) { noMail = e.code; }
  ok('order without email is refused', noMail === 'VALIDATION_ERROR', noMail);
  const M = await core.createOrder({ idem: 'mail-order-1', scrId: 'scr3', seatIds: ['h3r4s1', 'h3r4s2'], name: 'Почта <Тест>', phone: '87017770002', email: 'guest@example.com', offer: true, pd: true }, t, '9.9.9.7');
  ok('no letter when mail is not set up', (await core.mailTickets(M.id, t, 'https://x.test')) === 'OFF');
  useMailer(async (l) => { box.push(l); });
  ok('no letter for an unpaid order', (await core.mailTickets(M.id, t, 'https://x.test')) === 'SKIP' && box.length === 0);
  const paid = await core.adminAction({ orderId: M.id, action: 'approve' }, 'admin', t + 1000);
  const r1 = await Promise.all([core.mailTickets(M.id, t + 2000, 'https://x.test'), core.mailTickets(M.id, t + 2000, 'https://x.test')]);
  const l = box[0] || {};
  ok('paid order: exactly one letter', r1.sort().join() === 'ALREADY,SENT' && box.length === 1, r1.join());
  ok('letter has link, seats and ticket numbers', l.to === 'guest@example.com' && l.text.includes('https://x.test/#/order/' + M.token) && paid.tickets.every((k) => l.text.includes(k.number) && l.html.includes(k.number)) && l.html.includes('&lt;Тест&gt;') && !l.html.includes('<Тест>'));
  ok('order shows when the letter went', !!(await core.getOrdersByTokens([M.token], t + 3000))[0].mailAt);
  ok('admin can send again', (await core.mailTickets(M.id, t + 4000, 'https://x.test', true)) === 'SENT' && box.length === 2);
  useMailer(async () => { throw new Error('mailbox full'); });
  const f = await core.mailTickets(M.id, t + 5000, 'https://x.test', true), o2 = (await core.getOrdersByTokens([M.token], t + 6000))[0];
  ok('failed letter: order stays paid, error is kept', f === 'FAILED' && o2.status === 'PAID' && o2.mailErr === 'mailbox full' && !o2.mailAt, JSON.stringify([f, o2.status, o2.mailErr]));
  useMailer(null);
}
// reader was down at upload → receipt waits for a human → admin runs the reader again
{
  const t = late + 1500000, img = 'data:image/jpeg;base64,AAAA';
  const mk = async (n, seat) => { const o = await core.createOrder(base({ idem: 'reread-order-' + n, scrId: 'scr3', seatIds: [seat], phone: '8701888000' + n }), t, '8.8.8.' + n); const r = await core.submitReceipt(o.token, img, t + 1000, async () => { throw new Error('engine down'); }); return [o, r]; };
  const good = (num, amount = 2000) => async () => ({ success: true, number: num, amount, recipientOk: true, paidAt: t + 500, paidAtText: 'x', sender: 'Тест Т.', text: 'txt' });
  const [a, ra] = await mk(1, 'h3r5s1'), [b] = await mk(2, 'h3r5s2'), [c] = await mk(3, 'h3r5s3');
  ok('reader down → receipt waits for a human', ra.review === true && ra.order.review === true);
  const r1 = await core.rereadReview(a.id, t + 7200000, good('909000000000000001'));
  ok('read again: correct receipt → paid, ticket issued', r1.ok && r1.order.status === 'PAID' && r1.order.tickets.length === 1, JSON.stringify([r1.ok, r1.problems]));
  const r2 = await core.rereadReview(b.id, t + 7200000, good('909000000000000001'));
  ok('read again: number already used → stays in review', !r2.ok && r2.problems.join() === 'DUPLICATE' && r2.order.status === 'PENDING_PAYMENT' && r2.order.review, JSON.stringify(r2.problems));
  const r3 = await core.rereadReview(c.id, t + 7200000, good('909000000000000003', 864));
  const ov = await core.adminOverview(t + 7200000), rc3 = ov.receipts.find((x) => x.order_id === c.id);
  ok('read again: wrong amount → stays in review, admin sees what was read', !r3.ok && r3.problems.join() === 'WRONG_AMOUNT' && rc3.status === 'REVIEW' && rc3.amount === 864 && rc3.number === '909000000000000003', JSON.stringify([r3.problems, rc3.status, rc3.amount]));
  let again = null; try { await core.rereadReview(a.id, t + 7300000, good('909000000000000009')); } catch (e) { again = e.code; }
  ok('read again on a paid order is refused', again === 'CONFLICT', again);
}
// the reader must not keep memory after each receipt (a busy server once ran out after a few dozen)
{
  const R = await import('../netlify/functions/lib/receipt.mjs'), fsm = await import('node:fs');
  const pic = fsm.readFileSync(new URL('../netlify/functions/data/selftest.jpg', import.meta.url));
  await R.readReceipt(pic); const before = process.memoryUsage().rss;
  for (let k = 0; k < 25; k++) await R.readReceipt(pic);
  const grew = Math.round((process.memoryUsage().rss - before) / 1048576);
  ok('25 receipts in a row: memory stays flat', grew < 120, grew + ' MB');
}
// VIP hall: closed until the admin opens it, has its own price
{
  const t = late + 2500000;
  const st0 = await core.publicState(t);
  let closed = null; try { await core.createOrder(base({ idem: 'vip-closed-order', scrId: 'scr5', seatIds: ['h5r1s1'], phone: '87019990001' }), t, '7.7.7.1'); } catch (e) { closed = e.code; }
  ok('VIP hall is closed by default', st0.hallsOpen.scr5 === false && closed === 'SALES_CLOSED', closed);
  ok('VIP price is 5 000 ₸ unless the admin changes it', st0.vipPrice === 5000 && st0.price === 2000, st0.vipPrice);
  let bad = null; try { await core.saveSettings({ vipPrice: 5 }, 'admin', t); } catch (e) { bad = e.code; }
  await core.saveSettings({ vipPrice: 5000, hallsOpen: { ...st0.hallsOpen, scr5: true } }, 'admin', t);
  const st1 = await core.publicState(t);
  const v = await core.createOrder(base({ idem: 'vip-open-order-1', scrId: 'scr5', seatIds: ['h5r1s6', 'h5r3s1'], phone: '87019990002' }), t, '7.7.7.2');
  const n = await core.createOrder(base({ idem: 'vip-open-order-2', scrId: 'scr3', seatIds: ['h3r6s1'], phone: '87019990003' }), t, '7.7.7.3');
  ok('VIP price applies only in the VIP hall', bad === 'VALIDATION_ERROR' && st1.vipPrice === 5000 && v.total === 10000 && v.items.every((x) => x.price === 5000 && x.cat === 'VIP') && n.total === st1.price, JSON.stringify([bad, v.total, n.total]));
  let none = null; try { await core.createOrder(base({ idem: 'vip-open-order-3', scrId: 'scr5', seatIds: ['h5r1s7'], phone: '87019990004' }), t, '7.7.7.4'); } catch (e) { none = e.code; }
  ok('VIP hall has 18 seats, no seat 7', SCR.scr5.seats.size === 18 && !!none, none);
  const { useMailer } = await import('../netlify/functions/lib/mail.mjs'); const box = []; useMailer(async (l) => box.push(l));
  await core.adminAction({ orderId: v.id, action: 'approve' }, 'admin', t + 1000); await core.mailTickets(v.id, t + 2000, 'https://x.test');
  ok('letter names the VIP hall', box.length === 1 && box[0].text.includes('Алматы — VIP-зал') && !/зал VIP|VIP-зал-зал/.test(box[0].text));
  useMailer(null);
  await core.saveSettings({ hallsOpen: st0.hallsOpen }, 'admin', t + 3000);
}
// halls 3, 4 and VIP are hidden from the site; hidden halls cannot be bought even if marked "on sale"
{
  const t = late + 3500000;
  await core.saveSettings({ hallsHidden: { scr3: true, scr4: true, scr5: true } }, 'admin', t - 1);
  const st = await core.publicState(t);
  await core.saveSettings({ hallsOpen: { ...st.hallsOpen, scr3: true } }, 'admin', t);
  let e3 = null; try { await core.createOrder(base({ idem: 'hidden-hall-order', scrId: 'scr3', seatIds: ['h3r8s1'], phone: '87014440001' }), t, '6.6.6.1'); } catch (e) { e3 = e.code; }
  ok('hidden hall cannot be bought', e3 === 'SALES_CLOSED', e3);
  await core.saveSettings({ hallsHidden: { scr3: false } }, 'admin', t + 1);
  const st2 = await core.publicState(t + 2);
  const o3 = await core.createOrder(base({ idem: 'shown-again-order', scrId: 'scr3', seatIds: ['h3r8s1'], phone: '87014440002' }), t + 3, '6.6.6.2');
  ok('admin can show a hall again (others stay hidden)', !st2.hallsHidden.scr3 && st2.hallsHidden.scr4 && st2.hallsHidden.scr5 && o3.status === 'PENDING_PAYMENT');
  await core.saveSettings({ hallsHidden: { scr3: true }, hallsOpen: st.hallsOpen }, 'admin', t + 4);
}
// after the show: mark every remaining ticket as used
{
  const t = late + 4500000;
  const ov0 = await core.adminOverview(t), all0 = ov0.orders.flatMap((o) => o.tickets.map((k) => ({ o: o.status, s: k.status })));
  const valid0 = all0.filter((x) => x.s === 'VALID').length, cancelled0 = all0.filter((x) => x.s === 'CANCELLED').length, used0 = all0.filter((x) => x.s === 'USED').length;
  const r = await core.markAllUsed('admin', t);
  const all1 = (await core.adminOverview(t + 1)).orders.flatMap((o) => o.tickets);
  ok('mark all used: valid → used, cancelled untouched', valid0 > 0 && r.count === valid0 && all1.filter((k) => k.status === 'VALID').length === 0 && all1.filter((k) => k.status === 'CANCELLED').length === cancelled0 && all1.filter((k) => k.status === 'USED').length === used0 + valid0, JSON.stringify([valid0, r.count, cancelled0, used0]));
  ok('mark all used twice: nothing more to change', (await core.markAllUsed('admin', t + 2)).count === 0);
}
// admin can move the screening
{
  const t = late + 5500000; let bad = null;
  try { await core.saveSettings({ startsAt: '28.11 17:00' }, 'admin', t); } catch (e) { bad = e.code; }
  await core.saveSettings({ startsAt: '2026-11-28T18:30' }, 'admin', t);
  const st = await core.publicState(t);
  ok('admin changes date and time; bad format refused', bad === 'VALIDATION_ERROR' && st.startsAt === '2026-11-28T18:30', JSON.stringify([bad, st.startsAt]));
  await core.saveSettings({ startsAt: '2026-11-28T17:00' }, 'admin', t + 1);
}
// organiser reserve: 90 seats from row 1 in Almaty Зал 2
{
  const t = late + 6500000;
  const buyer = await core.createOrder(base({ idem: 'before-reserve-order', scrId: 'scr6', seatIds: ['h6r1s3'], phone: '87013330001' }), t, '5.5.5.1');
  const r = await core.adminReserve({ scrId: 'scr6', count: 90, fromRow: 1, note: 'Қонақтар' }, 'admin', t + 1);
  const rows = [...new Set(r.items.map((x) => x.r))];
  const st = (await core.publicState(t + 2)).taken.scr6 || {};
  ok('reserve 90 from row 1: paid at 0 ₸, 90 tickets, skips a held seat', r.status === 'PAID' && r.total === 0 && r.tickets.length === 90 && !r.items.some((x) => x.seatId === 'h6r1s3') && rows.join() === '1,2,3,4,5,6,7' && r.customer.name === 'Резерв — Қонақтар' && r.items.every((x) => st[x.seatId] === 'S'), JSON.stringify([r.status, r.total, r.tickets.length, rows]));
  let e2 = null; try { await core.adminReserve({ scrId: 'scr6', count: 50, fromRow: 1 }, 'admin', t + 3); } catch (e) { e2 = e.code; }
  let e3 = null; try { await core.createOrder(base({ idem: 'on-reserved-seat', scrId: 'scr6', seatIds: [r.items[0].seatId], phone: '87013330002' }), t + 4, '5.5.5.2'); } catch (e) { e3 = e.code; }
  ok('too many refused; reserved seat cannot be bought', e2 === 'SEATS_TAKEN' && e3 === 'SEATS_TAKEN', JSON.stringify([e2, e3]));
  const sc = await core.validateTicket({ qr: 'BZ1.' + r.tickets[0].token, scrId: 'scr6' }, 'staff', t + 5);
  await core.adminAction({ orderId: r.id, action: 'cancel' }, 'admin', t + 6);
  const st2 = (await core.publicState(t + 7)).taken.scr6 || {};
  ok('reserve ticket scans; cancelling frees all 90', sc.res === 'ACCEPTED' && r.items.every((x) => !st2[x.seatId]), sc.res);
  await core.cancelByCustomer(buyer.token, t + 8);
}
// shared list for the stand-alone concert page
{
  const share = await import('../netlify/functions/lib/share.mjs'); const { q: qq } = await import('../netlify/functions/lib/db.mjs');
  for (const st of share.SHARE_SCHEMA) await qq(st);
  // the real token is never kept in the repository; locally it can be supplied to run these checks
  const tokOf = process.env.ZU_TOKEN || (fs.existsSync('/tmp/biart/tok.json') ? JSON.parse(fs.readFileSync('/tmp/biart/tok.json', 'utf8')).token : null), ev = tokOf ? share.shareEvent(tokOf) : 'biart-2026-12';
  ok('concert token is accepted, a wrong one is not', ev === 'biart-2026-12' && (!tokOf || share.shareEvent(tokOf) === ev) && share.shareEvent('nope') === null && share.shareEvent(undefined) === null);
  const T = (no, r, s, extra = {}) => ({ no, tok: 'tok-' + no + '-' + 'x'.repeat(20), scr: 'c1', r, s, c: '5 A', n: '', b: 'b1', at: 1, ...extra });
  const a1 = await share.shareWrite(ev, { a: 'add', tickets: [T(1, 1, 1), T(2, 1, 2)] }, 1000);
  const a2 = await share.shareWrite(ev, { a: 'add', tickets: [T(3, 1, 3), T(4, 1, 2)] }, 1001);
  const l1 = (await share.shareList(ev)).tickets;
  ok('add; a taken seat refuses the whole batch', a1.ok && a1.added === 2 && !a2.ok && a2.error === 'CONFLICT' && l1.length === 2, JSON.stringify([a1, a2, l1.length]));
  const im = await share.shareWrite(ev, { a: 'import', tickets: [T(1, 1, 1), T(9, 1, 2), T(10, 5, 5)] }, 1002);
  ok('import: known skipped, seat clash reported, new added', im.added === 1 && im.clash.join() === '9', JSON.stringify(im));
  await share.shareWrite(ev, { a: 'patch', items: [{ tok: T(2).tok, f: { off: 5 } }, { tok: T(1).tok, f: { c: '5 Ә', tok: 'tok-1-renamed-xxxxxxxxxx' } }] }, 1003);
  const again = await share.shareWrite(ev, { a: 'add', tickets: [T(11, 1, 2)] }, 1004);
  const c1 = await share.shareWrite(ev, { a: 'checkin', tok: 'tok-1-renamed-xxxxxxxxxx' }, 1005), c2 = await share.shareWrite(ev, { a: 'checkin', tok: 'tok-1-renamed-xxxxxxxxxx' }, 1006), c3 = await share.shareWrite(ev, { a: 'checkin', tok: T(2).tok }, 1007), c4 = await share.shareWrite(ev, { a: 'checkin', tok: 'nothing' }, 1008);
  ok('cancel frees the seat; rename keeps the ticket; entrance marks shared', again.ok && c1.used === 0 && c2.used === 1005 && c3.off && c4.unknown, JSON.stringify([again, c1, c2, c3, c4]));
  const pb = await share.sharePublic(ev), pbx = await share.sharePublic('another-event');
  ok('public seat list shows taken seats only, no names', pb.ok && pb.taken.length > 0 && pb.taken.every((x) => x.length === 3 && typeof x[0] === 'string') && !JSON.stringify(pb).includes('tok-') && !pbx.ok, JSON.stringify(pb));
  const other = await share.shareList('another-event');
  ok('events are kept apart', other.tickets.length === 0);
}
// fake receipt found later → admin cancels, ticket stops working, seat returns
const E = await core.createOrder(base({ seatIds: ['h1r7s1'], phone: '87010000012' }), late, '12');
const ePaid = (await core.submitReceipt(E.token, IMG, late + 1000, fake({ number: '444444444444444444', paidAt: late }))).order;
const eCan = await core.adminAction({ orderId: E.id, action: 'cancel', note: 'Деньги не пришли' }, 'admin', late + 2000);
ok('admin cancels paid order: ticket dead, seat free', eCan.status === 'CANCELLED' && eCan.tickets[0].status === 'CANCELLED' && !(await core.publicState(late + 2000)).taken.scr1?.h1r7s1
  && (await core.validateTicket({ qr: 'BZ1.' + ePaid.tickets[0].token }, 'staff', late + 3000)).res === 'CANCELLED');
const ov = await core.adminOverview(late + 3000);
ok('admin overview lists orders, receipts and audit', ov.orders.length >= 6 && ov.receipts.length >= 6 && ov.audit.length >= 3 && ov.receipts.every((x) => !('image' in x)));

// real reader on the built-in self-test picture
const st = await readReceipt(fs.readFileSync(new URL('../netlify/functions/data/selftest.jpg', import.meta.url)));
ok('reader: self-test picture', st.number === '123456789012345678' && st.amount === 2000 && st.recipientOk && st.paidAtText === '01.01.2026 12:00', JSON.stringify({ n: st.number, a: st.amount, r: st.recipientOk, d: st.paidAtText }));

// real reader + real rules on a real receipt, if one is given
for (const f of (process.env.RECEIPT || '').split(',').filter(Boolean)) {
  const img = 'data:image/' + (f.endsWith('.png') ? 'png' : 'jpeg') + ';base64,' + fs.readFileSync(f).toString('base64');
  const o1 = await core.createOrder(base({ seatIds: ['h2r1s' + (1 + pass % 20)], scrId: 'scr2', phone: '8702' + String(1000000 + pass) }), T0, 'r' + pass);
  const t0 = Date.now(), res = await core.submitReceipt(o1.token, img, T0 + 4 * 60000);
  ok('REAL receipt ' + f.split('/').pop() + ' (' + (Date.now() - t0) + ' ms)', res.ok || res.problems.join() === 'DUPLICATE', res.ok ? 'accepted, ticket ' + res.order.tickets[0].number : res.problems.join(',') + ' ' + JSON.stringify(res.read));
  const o2 = await core.createOrder(base({ seatIds: ['h2r2s1', 'h2r2s2'], scrId: 'scr2', phone: '8703' + String(1000000 + pass) }), T0, 'q' + pass);
  const res2 = await core.submitReceipt(o2.token, img, T0 + 4 * 60000);
  ok('REAL receipt for a 2-ticket order → refused', !res2.ok, res2.problems.join(','));
  await core.cancelByCustomer(o2.token, T0 + 4 * 60000);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
