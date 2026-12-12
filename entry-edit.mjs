import {clone,validateState,monthDate,recurrenceForEvent,editEvent,sourceItemAmounts,reimbursementForExpense,isPayrollLoan} from './finance.mjs';
import {ledgerForMonth} from './budget.mjs';

export function entryEditDetails(state,target){
 let row=target.month&&ledgerForMonth(state,target.month).find(r=>r.id===target.id);
 if(!row&&target.event){
  const event=state.events.find(e=>e.id===target.id);if(!event||event.status==='void')throw new Error('Lançamento não encontrado.');
  const month=event.date?event.date.slice(0,7):event.month;
  if(event.purchaseId&&event.direction==='out')row=ledgerForMonth(state,monthDate(event.date,-1).slice(0,7)).find(r=>r.id===event.id);
  else row={...event,eventId:event.id,origin:'event',type:event.direction==='in'?'income':'expense',payment:event.account,month};
 }
 if(!row)throw new Error('Lançamento não encontrado neste mês.');
 const event=state.events.find(e=>e.id===(row.eventId||row.paymentEventId||row.id)),purchase=row.type==='expense'?state.purchases.find(p=>p.id===row.purchaseId):null;
 if(!purchase&&event?.source==='source'&&['invoice','installments','agreement','settlement'].includes(event.kind)&&row.origin==='event')throw new Error('Esta fatura reúne vários itens. Abra o cartão e edite a despesa individual.');
 if(event?.reimbursementChildren||event?.payrollAutoSalaryId)throw new Error('Abra o salário ou o item individual vinculado para corrigir este valor.');
 const series=event&&!purchase?recurrenceForEvent(state,event.id):null;
 return {row,event,purchase,series,amount:row.amount,description:row.description};
}
function parentTotals(s){for(const p of s.events.filter(e=>e.reimbursementChildren))p.amount=p.reimbursementChildren.reduce((n,id)=>n+s.events.find(e=>e.id===id).amount,0);}
function cashCorrection(s,e,delta){
 if(e.status==='paid'&&(e.applied||0)!==0){const change=e.direction==='in'?delta:-delta;e.applied+=change;s.settings.balance+=change;}
}
function updatePendingRefund(s,receipt,amount){
 if(!receipt||receipt.status!=='planned'&&!receipt.amountEditZeroShare)return;
 const e=s.events.find(e=>e.id===receipt.id);
 if(amount>0){e.amount=amount;e.status='planned';delete e.amountEditZeroShare;}
 else{e.status='void';e.amountEditZeroShare=true;}
}

// Returns a reviewable copy. The caller confirms the cash difference before persisting.
export function prepareAmountEdit(state,target,amount,scope='single'){
 validateState(state);
 if(!Number.isSafeInteger(amount)||amount<=0||amount>1e11)throw new Error('Informe um valor maior que zero em centavos válidos.');
 if(!['single','future'].includes(scope))throw new Error('Escolha alterar só este mês ou os próximos.');
 const info=entryEditDetails(state,target),{row,event,purchase}=info,delta=amount-row.amount;
 if(scope==='future'&&(!info.series||!['planned','deferred'].includes(event.status)))throw new Error('A recorrência só pode alterar ocorrências pendentes.');
 let s=clone(state);
 if(purchase){
  const p=s.purchases.find(p=>p.id===purchase.id),receipt=state.events.find(e=>e.purchaseId===p.id&&e.kind==='reimbursement');
  if(event){
   const parts=s.events.filter(e=>e.purchaseId===p.id&&e.direction==='out'&&e.kind==='card').sort((a,b)=>a.id.localeCompare(b.id,undefined,{numeric:true}));
   if(p.split)for(const [i,part]of parts.entries())part.myAmount??=Math.floor(p.split.myAmount/p.installments)+(i<p.split.myAmount%p.installments?1:0);
   const e=s.events.find(e=>e.id===event.id);cashCorrection(s,e,delta);e.amount=amount;
   if(p.split){const other=event.amount-(event.myAmount??row.myAmount);if(p.split.mode==='amount'&&amount<other)throw new Error('O total desta parcela não pode ser menor que a parte fixa da outra pessoa.');e.myAmount=p.split.mode==='amount'?amount-other:Math.round(amount*p.split.percent/100);}
   p.amount+=delta;
   if(p.split){p.split.myAmount=parts.reduce((n,e)=>n+e.myAmount,0);p.split.otherAmount=p.amount-p.split.myAmount;}
  }else{
   if(['Pix','Dinheiro'].includes(p.payment))s.settings.balance-=delta;
   else if(['VR','VA'].includes(p.payment)&&s.settings.benefits[p.payment]!==null)s.settings.benefits[p.payment]-=delta;
   p.amount=amount;if(p.split){if(p.split.mode==='amount'&&amount<p.split.otherAmount)throw new Error('O total não pode ser menor que a parte fixa da outra pessoa.');p.split.myAmount=p.split.mode==='amount'?amount-p.split.otherAmount:Math.round(amount*p.split.percent/100);p.split.otherAmount=amount-p.split.myAmount;}
  }
  if(p.split?.mode==='amount')p.split.percent=p.split.myAmount/p.amount*100;
  updatePendingRefund(s,receipt,p.split?.otherAmount??p.amount);
 }else if(['source','source-projection'].includes(row.origin)&&event?.kind!=='fixed'){
  if(event){
   const canonical=sourceItemAmounts(state,row.month),original=canonical.get(row.id);if(!original)throw new Error('O item não está vinculado à fatura.');
   const e=s.events.find(e=>e.id===event.id),difference=amount-original.amount,item=e.itemPayments?.find(p=>p.key===row.id);
   const paid=!!item||e.status==='paid'&&(row.sourceStatus!=='Pago'||e.applied===-e.amount);
   e.sourceItemAmounts={...e.sourceItemAmounts,...Object.fromEntries([...canonical].filter(([,v])=>v.eventId===e.id).map(([k,v])=>[k,v.amount])),[row.id]:amount};
   e.amount+=difference;if(item)item.amount=amount;if(paid){e.applied=(e.applied||0)-difference;s.settings.balance-=difference;}
  }else{
   const original=s.history.find(r=>r.id===row.id);if(!original)throw new Error('Não há fatura vinculada para editar esta previsão.');
   original.amount=amount;original.originalAmount=amount/100;
  }
  updatePendingRefund(s,reimbursementForExpense(state,row),amount);
 }else if(event){
  if(['planned','deferred'].includes(event.status)&&!event.itemPayments?.length){
   s=editEvent(state,{...event,amount},scope);
  }else{
   if(event.itemPayments?.length)throw new Error('Esta fatura possui pagamentos por item. Edite o item individual no cartão.');
   if(isPayrollLoan(event))throw new Error('Para corrigir o desconto já realizado, reabra o salário vinculado.');
   const e=s.events.find(e=>e.id===event.id);cashCorrection(s,e,delta);e.amount=amount;
  }
  if(row.type==='expense'){
   updatePendingRefund(s,reimbursementForExpense(state,row),amount);
   if(scope==='future')for(const target of info.series.targets)for(const receipt of state.events.filter(e=>e.kind==='reimbursement'&&e.expenseKey===target.id))updatePendingRefund(s,receipt,amount);
  }
 }else throw new Error('Não foi possível identificar o lançamento.');
 parentTotals(s);validateState(s);
 return {state:s,description:info.description,oldAmount:row.amount,amount,balanceChange:s.settings.balance-state.settings.balance,scope};
}
