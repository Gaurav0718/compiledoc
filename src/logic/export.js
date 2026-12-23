// xlsx is a large library only needed when someone actually exports —
// loaded on demand instead of bloating every page's initial bundle.

// DD-MM-YYYY  e.g. 26-12-2025  → for Excel
function fmtXLSX(d) {
  if (!d) return '';
  const dt = new Date(d + 'T00:00:00');
  if (isNaN(dt)) return d;
  const dd = String(dt.getDate()).padStart(2,'0');
  const mm = String(dt.getMonth()+1).padStart(2,'0');
  return `${dd}-${mm}-${dt.getFullYear()}`;
}

// DD-Mon-YYYY  e.g. 26 Dec 2025  → for PDF
function fmtPDF(d) {
  if (!d) return '';
  const dt = new Date(d + 'T00:00:00');
  if (isNaN(dt)) return d;
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const dd = String(dt.getDate()).padStart(2,'0');
  return `${dd} ${months[dt.getMonth()]} ${dt.getFullYear()}`;
}

// Paid-by / split-between / per-person details, only when the group tracks who
// paid (Trip and Split groups). `opts.balances` comes from calculateBalances /
// calculateSplitwiseBalances, `opts.splitsMap` is expense_id -> [{member_id, share}].
function breakdown(expenses, members, opts = {}) {
  const nameOf = (id) => members?.find(m => m.id === id)?.name || '—';
  const hasPaidBy = !!members?.length && expenses.some(e => e.paid_by && members.some(m => m.id === e.paid_by));
  const activeCount = (members || []).filter(m => m.active !== false).length;
  const splitText = (e) => {
    const sp = opts.splitsMap?.[e.id] || [];
    if (!sp.length) return activeCount ? `Everyone (${activeCount})` : '—';
    const equal = sp.every(x => Math.abs(x.share - sp[0].share) < 0.01);
    if (equal && sp.length === activeCount) return `Everyone (${sp.length})`;
    return sp.map(x => equal ? nameOf(x.member_id) : `${nameOf(x.member_id)} ${Math.round(x.share * 100) / 100}`).join(', ');
  };
  const people = (opts.balances || [])
    .filter(b => b.active !== false || Math.abs(b.paid) > 0.01 || Math.abs(b.share) > 0.01 || Math.abs(b.balance) > 0.01)
    .map(b => ({ name: b.name + (b.active === false ? ' (removed)' : ''), paid: b.paid, cost: b.share,
                 settled: b.balance - (b.paid - b.share), balance: b.balance }));
  return { nameOf, hasPaidBy, splitText, people, hasSettled: people.some(p => Math.abs(p.settled) > 0.01) };
}

export async function exportXLSX(groupName, collections, expenses, tally, members, settlements, opts) {
  const XLSX = await import('xlsx');
  const wb = XLSX.utils.book_new();
  const summaryData = [
    ['CompileDoc – Financial Report'],
    ['Group:', groupName],
    ['Exported:', fmtXLSX(new Date().toISOString().split('T')[0])],
    [],
    ['SUMMARY'],
    ['Total Collected', tally.totalCollected],
    ['Total Expenses', tally.totalExpenses],
    ['Balance', tally.balance],
  ];
  const ws1 = XLSX.utils.aoa_to_sheet(summaryData);
  ws1['!cols'] = [{ wch: 30 }, { wch: 20 }];
  XLSX.utils.book_append_sheet(wb, ws1, 'Summary');

  const collData = [
    ['#', 'Contributor', 'Amount (₹)', 'Payment Mode', 'Notes', 'Date'],
    ...collections.map((c,i) => [i+1, c.member_name, c.amount, c.payment_mode||'Cash', c.notes||'', fmtXLSX(c.date)]),
    [],['','TOTAL', collections.reduce((s,c)=>s+c.amount,0),'','','']
  ];
  const ws2 = XLSX.utils.aoa_to_sheet(collData);
  ws2['!cols'] = [{ wch:5 },{ wch:25 },{ wch:15 },{ wch:16 },{ wch:30 },{ wch:14 }];
  XLSX.utils.book_append_sheet(wb, ws2, 'Collections');

  const bd = breakdown(expenses, members, opts);
  const expData = bd.hasPaidBy ? [
    ['#', 'Date', 'Description', 'Category', 'Paid By', 'Split Between', 'Amount (₹)'],
    ...expenses.map((e,i) => [i+1, fmtXLSX(e.date), e.notes||'', e.category, bd.nameOf(e.paid_by), bd.splitText(e), e.amount]),
    [],['','','','','','TOTAL', expenses.reduce((s,e)=>s+e.amount,0)]
  ] : [
    ['#', 'Category', 'Description', 'Amount (₹)', 'Payment Mode', 'Date'],
    ...expenses.map((e,i) => [i+1, e.category, e.notes||'', e.amount, e.payment_mode||'Cash', fmtXLSX(e.date)]),
    [],['','','TOTAL', expenses.reduce((s,e)=>s+e.amount,0),'','']
  ];
  const ws3 = XLSX.utils.aoa_to_sheet(expData);
  ws3['!cols'] = bd.hasPaidBy
    ? [{ wch:5 },{ wch:12 },{ wch:30 },{ wch:16 },{ wch:18 },{ wch:40 },{ wch:14 }]
    : [{ wch:5 },{ wch:22 },{ wch:35 },{ wch:15 },{ wch:16 },{ wch:14 }];
  XLSX.utils.book_append_sheet(wb, ws3, 'Expenses');

  if (bd.people.length) {
    const r2 = (n) => Math.round(n * 100) / 100;
    const pData = [
      ['Name', 'Paid (₹)', 'Cost / Share (₹)', ...(bd.hasSettled ? ['Settled (₹)'] : []), 'Balance (₹)', 'Status'],
      ...bd.people.map(p => [p.name, r2(p.paid), r2(p.cost), ...(bd.hasSettled ? [r2(p.settled)] : []), r2(p.balance),
        p.balance > 0.5 ? 'gets back' : p.balance < -0.5 ? 'owes' : 'settled']),
    ];
    const ws5 = XLSX.utils.aoa_to_sheet(pData);
    ws5['!cols'] = [{ wch:22 },{ wch:14 },{ wch:16 },{ wch:14 },{ wch:14 },{ wch:12 }];
    XLSX.utils.book_append_sheet(wb, ws5, 'Per Person');
  }

  if (members?.length) {
    const mData = [['#','Name','Role'], ...members.map((m,i)=>[i+1,m.name,m.role])];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(mData), 'Members');
  }

  if (settlements?.length) {
    const nameOf = (id) => members?.find(m=>m.id===id)?.name || id;
    const setData = [
      ['#','From','To','Amount (₹)','Notes','Date'],
      ...settlements.map((s,i) => [i+1, nameOf(s.from_member), nameOf(s.to_member), s.amount, s.notes||'', fmtXLSX(s.date)]),
    ];
    const ws4 = XLSX.utils.aoa_to_sheet(setData);
    ws4['!cols'] = [{ wch:5 },{ wch:20 },{ wch:20 },{ wch:15 },{ wch:30 },{ wch:14 }];
    XLSX.utils.book_append_sheet(wb, ws4, 'Settlements');
  }
  XLSX.writeFile(wb, `${groupName.replace(/\s+/g,'_')}_CompileDoc.xlsx`);
}

// The report is written into a same-origin window, so any user-entered text
// (group/member names, notes) must be escaped or it runs as live HTML/script.
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[ch]));

export function exportPDF(groupName, collections, expenses, tally, members, settlements, opts) {
  const hasCollections = collections.length > 0;
  const bd = breakdown(expenses, members, opts);
  const owe = opts?.settleTxns || [];
  const fmt = (n) => `Rs. ${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
  const date = fmtPDF(new Date().toISOString().split('T')[0]) + ' ' + new Date().toLocaleTimeString('en-IN', {hour:'2-digit',minute:'2-digit'});
  const win = window.open('', '_blank');
  if (!win) return;
  win.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8">
    <title>${esc(groupName)} – CompileDoc Report</title>
    <style>
      body{font-family:-apple-system,BlinkMacSystemFont,'SF Pro Display',sans-serif;font-size:13px;padding:32px;color:#111;line-height:1.6}
      h1{font-size:22px;font-weight:700;margin-bottom:4px}
      .meta{color:#666;font-size:12px;margin-bottom:24px}
      table{width:100%;border-collapse:collapse;margin:12px 0}
      th{text-align:left;padding:8px 10px;background:#f4f4f4;font-size:11px;text-transform:uppercase;letter-spacing:.05em}
      td{padding:8px 10px;border-bottom:1px solid #eee;font-size:13px}
      .amount{text-align:right;font-weight:600}
      .total-row td{font-weight:700;background:#fafafa;border-top:2px solid #333}
      .summary{display:grid;grid-template-columns:1fr 1fr 1fr;gap:14px;margin:18px 0}
      .box{border:1px solid #ddd;padding:14px;border-radius:8px}
      .box .label{font-size:10px;color:#888;text-transform:uppercase}
      .box .value{font-size:20px;font-weight:700;margin-top:4px}
      .deficit{color:#c0392b}.surplus{color:#27ae60}
      h2{font-size:14px;margin:24px 0 8px;border-bottom:2px solid #333;padding-bottom:4px}
      .muted{color:#888;font-size:11px}.small{font-size:11px;color:#444}
      .pos{color:#27ae60}.neg{color:#c0392b}
      tr{page-break-inside:avoid}
      @media print{body{padding:16px}}
    </style></head><body>
    <h1>CompileDoc – Financial Report</h1>
    <div class="meta">Group: <strong>${esc(groupName)}</strong> | Generated: ${date}</div>
    ${hasCollections ? `<div class="summary">
      <div class="box"><div class="label">Total Collected</div><div class="value">${fmt(tally.totalCollected)}</div></div>
      <div class="box"><div class="label">Total Expenses</div><div class="value">${fmt(tally.totalExpenses)}</div></div>
      <div class="box"><div class="label">Balance</div><div class="value ${tally.isDeficit?'deficit':'surplus'}">${fmt(Math.abs(tally.balance))} ${tally.isDeficit?'▼ Deficit':'▲ Surplus'}</div></div>
    </div>
    <h2>Collections (${collections.length} entries)</h2>
    <table><tr><th>#</th><th>Contributor</th><th>Payment</th><th>Notes</th><th class="amount">Amount</th><th>Date</th></tr>
    ${collections.map((c,i)=>`<tr><td>${i+1}</td><td>${esc(c.member_name)}</td><td>${esc(c.payment_mode||'Cash')}</td><td>${esc(c.notes||'—')}</td><td class="amount">${fmt(c.amount)}</td><td style="white-space:nowrap">${fmtPDF(c.date)}</td></tr>`).join('')}
    <tr class="total-row"><td colspan="4">TOTAL</td><td class="amount">${fmt(tally.totalCollected)}</td><td></td></tr></table>` : `<div class="summary">
      <div class="box"><div class="label">Total Expenses</div><div class="value">${fmt(tally.totalExpenses)}</div></div>
    </div>`}
    ${bd.people.length ? `<h2>Per Person</h2>
    <table><tr><th>Name</th><th class="amount">Paid</th><th class="amount">Cost (share)</th>${bd.hasSettled ? '<th class="amount">Settled</th>' : ''}<th class="amount">Balance</th></tr>
    ${bd.people.map(p => `<tr><td>${esc(p.name)}</td><td class="amount">${fmt(p.paid)}</td><td class="amount">${fmt(p.cost)}</td>${bd.hasSettled ? `<td class="amount">${fmt(p.settled)}</td>` : ''}<td class="amount ${p.balance>0.5?'pos':p.balance<-0.5?'neg':''}">${p.balance>0.5?'gets back '+fmt(p.balance):p.balance<-0.5?'owes '+fmt(-p.balance):'settled'}</td></tr>`).join('')}
    <tr class="total-row"><td>TOTAL</td><td class="amount">${fmt(bd.people.reduce((s,p)=>s+p.paid,0))}</td><td class="amount">${fmt(bd.people.reduce((s,p)=>s+p.cost,0))}</td>${bd.hasSettled ? '<td></td>' : ''}<td></td></tr></table>
    <div class="muted">Cost = that person's share of every expense they were part of. Balance = Paid − Cost${bd.hasSettled ? ' + settle-ups' : ''}.</div>` : ''}
    ${owe.length ? `<h2>Who Owes Whom</h2>
    <table><tr><th>From</th><th>To</th><th class="amount">Amount</th></tr>
    ${owe.map(t => `<tr><td>${esc(t.from)}</td><td>${esc(t.to)}</td><td class="amount">${fmt(t.amount)}</td></tr>`).join('')}</table>` : ''}
    <h2>Expenses (${expenses.length} entries)</h2>
    ${bd.hasPaidBy ? `<table><tr><th>#</th><th>Date</th><th>Description</th><th>Paid By</th><th>Split Between</th><th class="amount">Amount</th></tr>
    ${expenses.map((e,i)=>`<tr><td>${i+1}</td><td style="white-space:nowrap">${fmtPDF(e.date)}</td><td>${esc(e.notes||e.category)}${e.notes ? `<div class="muted">${esc(e.category)}</div>` : ''}</td><td><strong>${esc(bd.nameOf(e.paid_by))}</strong></td><td class="small">${esc(bd.splitText(e))}</td><td class="amount">${fmt(e.amount)}</td></tr>`).join('')}
    <tr class="total-row"><td colspan="5">TOTAL</td><td class="amount">${fmt(tally.totalExpenses)}</td></tr></table>` : `<table><tr><th>#</th><th>Category</th><th>Payment</th><th>Description</th><th class="amount">Amount</th><th>Date</th></tr>
    ${expenses.map((e,i)=>`<tr><td>${i+1}</td><td>${esc(e.category)}</td><td>${esc(e.payment_mode||'Cash')}</td><td>${esc(e.notes||'—')}</td><td class="amount">${fmt(e.amount)}</td><td style="white-space:nowrap">${fmtPDF(e.date)}</td></tr>`).join('')}
    <tr class="total-row"><td colspan="4">TOTAL</td><td class="amount">${fmt(tally.totalExpenses)}</td><td></td></tr></table>`}
    ${settlements?.length ? (() => {
      const nameOf = (id) => members?.find(m=>m.id===id)?.name || id;
      return `<h2>Settlements (${settlements.length} entries)</h2>
      <table><tr><th>#</th><th>From</th><th>To</th><th>Notes</th><th class="amount">Amount</th><th>Date</th></tr>
      ${settlements.map((s,i)=>`<tr><td>${i+1}</td><td>${esc(nameOf(s.from_member))}</td><td>${esc(nameOf(s.to_member))}</td><td>${esc(s.notes||'—')}</td><td class="amount">${fmt(s.amount)}</td><td style="white-space:nowrap">${fmtPDF(s.date)}</td></tr>`).join('')}
      </table>`;
    })() : ''}
    <script>window.onload=()=>window.print()<\/script></body></html>`);
  win.document.close();
}
