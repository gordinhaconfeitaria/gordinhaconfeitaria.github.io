/* ============================================================================
   GORDINHA CONFEITARIA DELIVERY · App do Cliente + Painel da loja
   v1 (16/12/2026), feito a partir do DM Espetinho v67, com:
   - pagamento só na entrega/retirada (Pix na maquininha, cartão, dinheiro). Sem Pix pelo app.
   - termos de uso + política de privacidade (aceite guardado no servidor), CPF opcional para a nota.
   - segunda a sábado: retirada das 8h às 20h e entrega das 14h30 às 19h30. Domingo fechado.
   - painel no computador com impressão automática pelo cabo (Chrome em modo quiosque).
   ============================================================================ */
'use strict';
var LSKEY = 'gordinha_v1';           // estado compartilhado (loja, cardápio, pedidos, clientes)
var MEKEY = 'gordinha_me';           // perfil do cliente (local, não sincroniza entre cliente/dono)
var APP_MODE = (typeof window!=='undefined' && window.GD_APP==='admin') ? 'admin' : 'cliente';
var REVKEY = 'gordinha_rev';          // token de versão: muda a cada gravação, pra detectar mudança de outra aba/PWA
var CARTKEY = 'gordinha_cart';        // carrinho do cliente (local, sobrevive ao recarregar)
var ADMKEY = 'gordinha_adm';          // sessão do painel (token do servidor): vale 8 horas e renova sozinha enquanto o painel está aberto
var ADM_SESSAO_MS = 8*3600e3;
var CHKKEY = 'gordinha_chk';          // estado do checkout (retomar na mesma tela se o app recarregar ao voltar do WhatsApp)
var lastRev = null;
var _cardRev = null;     // versão do CARDÁPIO (canal leve): muda só quando o dono edita o cardápio
var _cardDoServidor = false;   // v61: o cardápio na memória já veio do servidor nesta sessão? (antes disso é o de reserva embutido)
var _pushing = 0;        // nº de envios (PUT /estado) em andamento: enquanto >0, não puxo/sobrescrevo meu estado
var _lastPushTs = 0;     // timestamp do meu último envio: por alguns segundos, ignoro estados mais VELHOS que ele (evita apagar pedido recém-criado)
function revTs_(rev){ var m=/^(\d+)/.exec(String(rev||'')); return m?parseInt(m[1],10):0; }
var bc = null; try{ if(typeof BroadcastChannel!=='undefined') bc = new BroadcastChannel('gordinha'); }catch(e){ bc=null; }
/* ===== Servidor próprio (VPS): cardápio, pedidos, contas ===== */
var API_BASE = 'https://api-gordinha.lecomigo.tech';            // back-end no VPS (pasta separada do DM)
var CLOUD = !!(API_BASE && typeof window!=='undefined' && typeof window.fetch!=='undefined');
/* SEGURANÇA (v55): o app NÃO tem chave nem senha. Toda escrita vai com o token do LOGIN, validado pelo servidor:
   - painel: sessão do dono/equipe (usuário + senha conferidos no servidor)
   - cliente: token do WhatsApp (emitido pelo servidor no Entrar/Cadastrar) */
var CLITOKKEY = 'gordinha_clitok';    // token do cliente {w:whats, t:token}
function admToken_(){ try{ var s=JSON.parse(localStorage.getItem(ADMKEY)||'null'); return (s&&s.token&&s.exp>Date.now())?s.token:''; }catch(e){ return ''; } }
function cliTok_(){ try{ var s=JSON.parse(localStorage.getItem(CLITOKKEY)||'null'); return (s&&s.t&&s.w)?s:null; }catch(e){ return null; } }
function cliToken_(){ var s=cliTok_(); return (s && typeof UI!=='undefined' && UI.me && s.w===telDig(UI.me.tel)) ? s.t : ''; }
// chamada à API: devolve {status, json} (status 0 = sem rede). auth=true manda o token do login deste app.
function apiCall(method,path,body,auth){
  var h={}; if(body!==undefined) h['content-type']='application/json';
  if(auth){ var t=(APP_MODE==='admin')?admToken_():cliToken_(); if(t) h['authorization']='Bearer '+t; }
  return window.fetch(API_BASE+path,{method:method,cache:'no-store',headers:h,body:(body!==undefined?JSON.stringify(body):undefined)})
    .then(function(r){ return r.json().then(function(j){ return {status:r.status,json:j}; },function(){ return {status:r.status,json:null}; }); })
    .then(function(res){
      if(auth && APP_MODE==='admin'){ if(res.status===401) confirmarSessaoAdm_(); else if(res.status>=200&&res.status<300) renovarSessaoLocal_(); }   // v7: 401 avulso não derruba o painel
      else if(res.status===401 && auth) sessaoInvalida_();
      return res; })
    .catch(function(){ return {status:0,json:null}; });
}
function apiGet(path,auth){ return apiCall('GET',path,undefined,auth).then(function(r){ return (r.status>=200&&r.status<300)?r.json:null; }); }
function apiPut(path,body){ return apiCall('PUT',path,body,true).then(function(r){ return (r.status>=200&&r.status<300)?r.json:null; }); }
function apiPost(path,body){ return apiCall('POST',path,body,true).then(function(r){ return (r.status>=200&&r.status<300)?r.json:null; }); }
// o servidor recusou o token: painel volta pro login; cliente renova o token no próximo envio
var _avisouSessao=false;
function sessaoInvalida_(){
  if(APP_MODE==='admin'){
    if(UI.adm&&UI.adm.logged){ UI.adm.logged=false; UI.adm.user=null; UI.adm.order=null; UI.adm.mais=null; limparSessaoAdm_(); render(); if(!_avisouSessao){ _avisouSessao=true; toast('Sua sessão terminou. Entre de novo com usuário e senha.','err'); setTimeout(function(){ _avisouSessao=false; },5000); } }
  } else { try{ localStorage.removeItem(CLITOKKEY); }catch(e){} }
}
/* v7 (19/12): o painel não cai à toa.
   - um 401 avulso NÃO desloga: antes, pergunta ao servidor (/admin/eu) se a sessão do painel ainda vale;
   - a sessão vale 8 horas e renova sozinha enquanto o painel está aberto (o computador do balcão não cai no meio do expediente);
   - fechado ou parado por mais de 8 horas, pede o login de novo. */
function renovarSessaoLocal_(exp){ try{ var s=JSON.parse(localStorage.getItem(ADMKEY)||'null'); if(s&&s.token){ s.exp=Number(exp)||(Date.now()+ADM_SESSAO_MS); localStorage.setItem(ADMKEY, JSON.stringify(s)); } }catch(e){} }
var _confSessao=null;
function confirmarSessaoAdm_(){
  if(_confSessao) return _confSessao;
  var t=admToken_();
  var p=t ? window.fetch(API_BASE+'/admin/eu',{cache:'no-store',headers:{authorization:'Bearer '+t}}).then(function(r){ return r.status; },function(){ return 0; }) : Promise.resolve(401);
  _confSessao=p.then(function(st){ _confSessao=null; if(st===401) sessaoInvalida_(); else if(st>=200&&st<300) renovarSessaoLocal_(); });
  return _confSessao;
}
var _ultSessaoPing=0;
function manterSessaoAdm_(forcar){   // a cada 10 min e quando a janela volta: renova as 8 horas no servidor
  if(APP_MODE!=='admin' || !CLOUD || PREVIEW || !(UI.adm&&UI.adm.logged)) return;
  if(!forcar && Date.now()-_ultSessaoPing<60000) return;
  _ultSessaoPing=Date.now();
  apiCall('GET','/admin/eu',undefined,true).then(function(r){ if(r.status===200 && r.json && r.json.expira) renovarSessaoLocal_(r.json.expira); });
}
// modo vitrine: abrir com ?preview=1 mostra o cardápio do código (seed) SEM tocar na nuvem nem no site real
var PREVIEW = (typeof location!=='undefined') && /[?&]preview=1/.test((location.search||''));
var PERMITIR_PEDIDO_SEMPRE = false; // trava de horário ATIVA (uso oficial): cliente só finaliza dentro do expediente.
var $  = function(id){ return document.getElementById(id); };
var esc = function(s){ return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];}); };
var money = function(v){ return 'R$ ' + (Number(v)||0).toFixed(2).replace('.', ','); };
var uid = function(p){ return (p||'id') + Math.random().toString(36).slice(2,8); };
function nowHM(){ var d=new Date(); return (''+d.getHours()).padStart(2,'0')+':'+(''+d.getMinutes()).padStart(2,'0'); }
function hoje(){ var d=new Date(); return d.toLocaleDateString('pt-BR'); }
function fmtTel(t){ var d=telDig(t); if(d.length===11) return '('+d.slice(0,2)+') '+d.slice(2,7)+'-'+d.slice(7); if(d.length===10) return '('+d.slice(0,2)+') '+d.slice(2,6)+'-'+d.slice(6); return String(t||''); }
function maskTel(t){ t=String(t||''); if(t.length<8) return t; return t.slice(0,-4).replace(/\d/g,'•')+t.slice(-4); }
function telDig(t){ var d=String(t||'').replace(/\D/g,''); if(d.length>11) d=d.slice(-11); return d; }   // compara telefone só pelos dígitos (ignora (), -, espaço, +55)

/* ============================ ÍCONES (SVG, sem emoji) ============================ */
var IC={
  heart:'<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/>',
  crown:'<path d="M4 17.5 2.8 7.8l5 3.7L12 5l4.2 6.5 5-3.7-1.2 9.7z"/><path d="M5 20.5h14"/>',
  eye:'<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  eyeoff:'<path d="M3 3l18 18"/><path d="M10.6 5.1A10.8 10.8 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.2M6.6 6.6C3.8 8.4 2 12 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  arrow:'<path d="M5 12h14"/><path d="M13 6l6 6-6 6"/>',
  cupcake:'<path d="M7 13h10l-1.4 7H8.4z"/><path d="M10 13l.5 7M14 13l-.5 7"/><path d="M6.5 13a3 3 0 0 1 .8-5.6A4.7 4.7 0 0 1 12 4a4.7 4.7 0 0 1 4.7 3.4 3 3 0 0 1 .8 5.6"/><path d="M12 4V2.5"/>',
  bag:'<path d="M5.5 8h13l-1.2 12.2a1 1 0 0 1-1 .8H7.7a1 1 0 0 1-1-.8z"/><path d="M9 10V7a3 3 0 0 1 6 0v3"/>',
  cardapio:'<path d="M3 2v7c0 1.1.9 2 2 2a2 2 0 0 0 2-2V2"/><path d="M7 2v20"/><path d="M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3Zm0 0v7"/>',
  cart:'<circle cx="8" cy="21" r="1"/><circle cx="19" cy="21" r="1"/><path d="M2 3h2l2.6 12.4a2 2 0 0 0 2 1.6h9.7a2 2 0 0 0 2-1.6L22 7H5"/>',
  receipt:'<path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1Z"/><path d="M8 7h8"/><path d="M8 11h8"/><path d="M8 15h5"/>',
  user:'<circle cx="12" cy="8" r="4"/><path d="M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1"/>',
  search:'<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
  plus:'<path d="M12 5v14"/><path d="M5 12h14"/>',
  minus:'<path d="M5 12h14"/>',
  trash:'<path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M6 6v14a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V6"/><path d="M10 11v6"/><path d="M14 11v6"/>',
  back:'<path d="m15 18-6-6 6-6"/>',
  chev:'<path d="m9 18 6-6-6-6"/>',
  check:'<path d="M20 6 9 17l-5-5"/>',
  checkc:'<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  printer:'<path d="M6 9V2h12v7"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><path d="M6 14h12v8H6z"/>',
  chart:'<path d="M3 3v18h18"/><rect x="7" y="10" width="3" height="8"/><rect x="12" y="6" width="3" height="12"/><rect x="17" y="13" width="3" height="5"/>',
  users:'<circle cx="9" cy="8" r="3.5"/><path d="M2 21v-1a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v1"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8"/><path d="M22 21v-1a5 5 0 0 0-4-4.9"/>',
  tag:'<path d="M20 12.5 12.5 20a1.7 1.7 0 0 1-2.4 0L3 12.9V4a1 1 0 0 1 1-1h8.9l7.1 7.1a1.7 1.7 0 0 1 0 2.4Z"/><circle cx="7.5" cy="7.5" r="1.2"/>',
  pix:'<path d="M12 3 3 12l9 9 9-9-9-9Z"/><path d="M8 12h8M12 8v8" opacity=".5"/>',
  cash:'<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 12h.01M18 12h.01"/>',
  card:'<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/>',
  delivery:'<circle cx="5.5" cy="17" r="2.8"/><circle cx="18.5" cy="17" r="2.8"/><path d="M8.3 17h4.9l3.4-6.4"/><path d="M13.1 10.6 11.8 7.9H9.3"/><path d="M5.5 17 7.7 10.6H11.4"/><path d="M15.4 10.6H19"/>',
  store:'<path d="M3 9 4.5 4h15L21 9"/><path d="M4 9v11h16V9"/><path d="M3 9h18"/><path d="M9 20v-5h6v5"/>',
  pin:'<path d="M12 21s-7-6.3-7-11a7 7 0 0 1 14 0c0 4.7-7 11-7 11Z"/><circle cx="12" cy="10" r="2.5"/>',
  chat:'<path d="M21 11.5a8.5 8.5 0 0 1-12.6 7.4L3 21l2.1-5.4A8.5 8.5 0 1 1 21 11.5Z"/>',
  bell:'<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M10.3 21a2 2 0 0 0 3.4 0"/>',
  logout:'<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
  camera:'<path d="M14.5 4h-5L8 6H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-4l-1.5-2Z"/><circle cx="12" cy="13" r="3.5"/>',
  edit:'<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  warn:'<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  info:'<circle cx="12" cy="12" r="9"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  lock:'<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  box:'<path d="m21 8-9-5-9 5v8l9 5 9-5Z"/><path d="M3 8l9 5 9-5"/><path d="M12 13v8"/>',
  star:'<path d="m12 3 2.9 5.9 6.5.9-4.7 4.6 1.1 6.4L12 18.6 6.2 21.8l1.1-6.4L2.6 9.8l6.5-.9Z"/>',
  gear:'<circle cx="12" cy="12" r="3"/><path d="M19.4 13.5a1.7 1.7 0 0 0 .3 1.9 2 2 0 1 1-2.3 3.2 1.7 1.7 0 0 0-2.7 1V21a2 2 0 1 1-4 0 1.7 1.7 0 0 0-2.7-1 2 2 0 1 1-2.3-3.2 1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.6-1H3a2 2 0 1 1 0-4 1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9 2 2 0 1 1 2.3-3.2 1.7 1.7 0 0 0 2.7-1V3a2 2 0 1 1 4 0 1.7 1.7 0 0 0 2.7 1 2 2 0 1 1 2.3 3.2 1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1H21a2 2 0 1 1 0 4 1.7 1.7 0 0 0-1.6 1Z"/>',
  x:'<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  image:'<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/>',
  percent:'<path d="M19 5 5 19"/><circle cx="7.5" cy="7.5" r="2"/><circle cx="16.5" cy="16.5" r="2"/>',
  gift:'<rect x="3" y="8" width="18" height="4" rx="1"/><path d="M12 8v13"/><path d="M4 12v8a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8"/><path d="M12 8S10.5 3 8 3a2.5 2.5 0 0 0 0 5"/><path d="M12 8s1.5-5 4-5a2.5 2.5 0 0 1 0 5"/>',
  paint:'<circle cx="13.5" cy="6.5" r="1.5"/><circle cx="17.5" cy="10.5" r="1.5"/><circle cx="8.5" cy="7.5" r="1.5"/><circle cx="6.5" cy="12.5" r="1.5"/><path d="M12 2a10 10 0 0 0 0 20c1 0 1.5-.8 1.5-1.5 0-.4-.2-.8-.5-1a1.5 1.5 0 0 1 1-2.5H16a4 4 0 0 0 4-4 8 8 0 0 0-8-9Z"/>',
  home:'<path d="m3 11 9-8 9 8"/><path d="M5 10v10h14V10"/>',
  attach:'<path d="M21 8 12 17a4 4 0 0 1-6-6l8-8a2.5 2.5 0 0 1 4 4l-8 8a1 1 0 0 1-2-2l7-7"/>',
  copy:'<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
  refresh:'<path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/><path d="M3 21v-5h5"/>',
  monitor:'<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
  phone:'<rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M11 18h2"/>',
  dot:'<circle cx="12" cy="12" r="4"/>'
};
function ic(name,cls){ return '<svg class="ic'+(cls?' '+cls:'')+'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+(IC[name]||'')+'</svg>'; }

/* glyphs de categoria (placeholder de foto) */
var GLYPH={
  espetinhos:'<path d="M4 20 20 4"/><circle cx="8.5" cy="13" r="2.4"/><circle cx="12.5" cy="9" r="2.4"/>',
  lanches:'<path d="M4 9a8 8 0 0 1 16 0Z"/><rect x="3" y="12" width="18" height="3" rx="1.5"/><path d="M5 18h14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2Z"/>',
  porcoes:'<path d="M7 8h10l-1 12H8Z"/><path d="M9.5 8V4M12 8V3M14.5 8V5"/>',
  bebidas:'<path d="M7 4h10l-1.4 16a1 1 0 0 1-1 .9H9.4a1 1 0 0 1-1-.9Z"/><path d="M7 9h10"/>',
  sobremesas:'<path d="M6 12h12l-1.4 8H7.4Z"/><path d="M7 12a5 5 0 0 1 10 0"/><path d="M12 4v3"/>',
  bolo:'<path d="M4 21h16"/><path d="M5 21v-7h14v7"/><path d="M5 14c1.5 1.5 3 1.5 4.5 0s3-1.5 4.5 0 3 1.5 5 0"/><path d="M7 14v-3h10v3"/><path d="M12 11V7"/><path d="M12 7c-.8-.8-.8-2 0-3 .8 1 .8 2.2 0 3Z"/>',
  pote:'<path d="M6 8h12l-1.2 12a1 1 0 0 1-1 .9H8.2a1 1 0 0 1-1-.9Z"/><path d="M5 8h14"/><path d="M7 13h10"/><path d="M8 8c0-2 1.8-4 4-4s4 2 4 4"/>',
  salgado:'<circle cx="12" cy="13" r="7"/><path d="M9 11.5h.01M14 10h.01M12 15h.01M15.5 14h.01"/>',
  _def:'<path d="M4 21h16"/><path d="M5 21v-7h14v7"/><path d="M5 14c1.5 1.5 3 1.5 4.5 0s3-1.5 4.5 0 3 1.5 5 0"/><path d="M7 14v-3h10v3"/><path d="M12 11V7"/>'
};
GLYPH.potes=GLYPH.pote; GLYPH.fatias=GLYPH.bolo; GLYPH.doces=GLYPH.sobremesas; GLYPH.salgados=GLYPH.salgado; GLYPH.bebida=GLYPH.bebidas;
function catGlyph(id){ return GLYPH[id]||GLYPH._def; }
function phG(glyph, hue){
  hue = hue==null?28:hue;
  var svg='<svg xmlns="http://www.w3.org/2000/svg" width="220" height="220">'+
    '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">'+
    '<stop offset="0" stop-color="hsl('+hue+',62%,86%)"/><stop offset="1" stop-color="hsl('+((hue+12)%360)+',52%,68%)"/></linearGradient></defs>'+
    '<rect width="220" height="220" fill="url(#g)"/>'+
    '<g transform="translate(62,62) scale(4)" fill="none" stroke="rgba(255,255,255,.95)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">'+glyph+'</g></svg>';
  return 'data:image/svg+xml;utf8,'+encodeURIComponent(svg);
}
// fotos de produto ficam no servidor como arquivo (/fotos/<nome>.jpg); a prévia local usa base64/arquivo do app
function fotoUrl(f){ return (f && f.charAt(0)==='/' && f.indexOf('/fotos/')===0) ? API_BASE+f : f; }
function prodImg(p){ return p.foto ? fotoUrl(p.foto) : phG(catGlyph(p.cat), p.hue==null?330:p.hue); }
function itemImg(it){ return it.foto ? fotoUrl(it.foto) : phG(catGlyph(it.cat), it.hue==null?330:it.hue); }

/* QR falso (só visual) */
function fakeQR(){
  var n=21, cell=6, s='', seed=7;
  function rnd(){ seed=(seed*1103515245+12345)&0x7fffffff; return seed/0x7fffffff; }
  for(var y=0;y<n;y++)for(var x=0;x<n;x++){
    var finder=(x<7&&y<7)||(x>=n-7&&y<7)||(x<7&&y>=n-7);
    var on = finder ? (x===0||x===6||y===0||y===6||(x>=2&&x<=4&&y>=2&&y<=4)) : rnd()>0.5;
    if(on) s+='<rect x="'+(x*cell)+'" y="'+(y*cell)+'" width="'+cell+'" height="'+cell+'"/>';
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 '+(n*cell)+' '+(n*cell)+'" fill="#171313">'+s+'</svg>';
}

/* ============================ ESTADO / SEED ============================ */
var S, UI, seedCounter=0;
function seed(){
  // Cardápio de EXEMPLO: aparece só na prévia local (sem servidor). Em produção os donos cadastram tudo pelo painel
  // e o app espera o cardápio do servidor (nunca mostra produto de exemplo para cliente de verdade).
  var produtos=[], pid=0;
  function novo(o){ pid++; return Object.assign({id:'p'+pid,desc:'',foto:null,disp:'disponivel',ordem:pid-1,variacoes:[],grupos:[],hue:330},o); }
  if(!CLOUD || PREVIEW){
    produtos.push(novo({nome:'Bolo no pote',preco:14,cat:'potes',desc:'Bolo no pote cremoso. Escolha o sabor.',sabores:['Ninho com morango','Chocolate','Prestígio']}));
    produtos.push(novo({nome:'Fatia de bolo',preco:9,nomeBase:'Fatia simples',cat:'fatias',desc:'Fatia generosa do bolo do dia.',variacoes:[{nome:'Fatia recheada',preco:12.5}]}));
    produtos.push(novo({nome:'Pão de queijo recheado',preco:7,cat:'salgados',hue:40,desc:'Pão de queijo quentinho e recheado.',sabores:['Frango com catupiry','Carne seca','Calabresa'],grupos:[{nome:'Adicionais',max:0,itens:[{nome:'Catupiry extra',preco:2}]}]}));
    produtos.push(novo({nome:'Refrigerante lata',preco:6,cat:'bebidas',hue:200,desc:'Lata 350ml gelada.'}));
  }
  var categorias = [
    {id:'potes',nome:'Bolos no pote',ordem:1,oculta:false},
    {id:'fatias',nome:'Fatias de bolo',ordem:2,oculta:false},
    {id:'doces',nome:'Doces',ordem:3,oculta:false},
    {id:'salgados',nome:'Salgados',ordem:4,oculta:false},
    {id:'bebidas',nome:'Bebidas',ordem:5,oculta:false}
  ];
  S = {
    loja:{ nome:'Gordinha Confeitaria', pausado:false, janelas:[['08:00','20:00']], janelaEntrega:['14:30','19:30'], diasEntrega:[1,2,3,4,5,6], entregaPausada:false,
      horario:'Segunda a sábado · 8h às 20h', diasLoja:[1,2,3,4,5,6], endereco:'Rua Sebastião Camargo Corrêa, 24, Novo Horizonte, Breu Branco/PA', whats:'(94) 99276-9745',
      instagram:'@a_gordinha_confeitaria', banner:'', taxaEntrega:0, prazoEntrega:'40-60 min',
      minPedido:0, retirada:true, aceitaPix:true, aceitaDinheiro:true, aceitaCartao:true },
    categorias:categorias, produtos:produtos, bairros:[],
    promos:(!CLOUD||PREVIEW)?[{id:'promo1',titulo:'Combo da tarde',desc:'Para dividir com quem você gosta.',preco:18,precoDe:20,itens:[{prodId:'p1',nome:'Bolo no pote',qty:1},{prodId:'p4',nome:'Refrigerante lata',qty:1}],foto:null,ativo:true}]:[], pedidos:[], clientes:[], equipe:[], audit:[]
  };
}

/* persistência */
function persistLocal(){ if(APP_MODE==='admin') return; try{ localStorage.setItem(MEKEY, JSON.stringify(UI.me)); localStorage.setItem(CARTKEY, JSON.stringify(UI.cart)); }catch(e){} }
var CHECKOUT_SCREENS=['carrinho','receber','endereco','dados','pagamento'];
// salva o passo do checkout (endereço, forma de pagamento, "já abriu o WhatsApp") pra retomar na mesma tela se o app recarregar
function persistChk(){
  if(APP_MODE==='admin') return;
  try{
    if(UI.cart.length && CHECKOUT_SCREENS.indexOf(UI.cli.screen)>=0){
      var ck=Object.assign({},UI.chk); ck.comprov=null;   // não guarda a imagem do comprovante (pode ser grande) — re-anexa se recarregar
      localStorage.setItem(CHKKEY, JSON.stringify({chk:ck, screen:UI.cli.screen, t:Date.now()}));
    } else { localStorage.removeItem(CHKKEY); }
  }catch(e){}
}
function restoreChk(){
  if(APP_MODE==='admin') return;
  try{
    var raw=localStorage.getItem(CHKKEY); if(!raw) return;
    var d=JSON.parse(raw); if(!d||!d.chk){ localStorage.removeItem(CHKKEY); return; }
    if(!UI.cart.length || CHECKOUT_SCREENS.indexOf(d.screen)<0 || (d.t && Date.now()-d.t > 6*60*60*1000)){ localStorage.removeItem(CHKKEY); return; } // sem sacola ou sessão velha (6h)
    UI.chk=Object.assign(UI.chk, d.chk);
    UI.cli.screen=d.screen;
  }catch(e){}
}
function saveCliente(){ persistLocal(); if(CLOUD) cloudCliUpsert(); }   // salva perfil + carrinho do cliente (local + conta na nuvem)
// cache local ENXUTO: tira as imagens base64 (comprovantes/fotos) que incham o localStorage e podem estourar a cota do celular.
// As imagens ficam na nuvem (VPS) e voltam no próximo cloudPull; o cache serve só pra pintar menu/loja na hora.
function cacheLeve_(s){
  if(!CLOUD) return s;   // modo local sem nuvem: mantém tudo (não há de onde re-baixar)
  try{ var c=JSON.parse(JSON.stringify(s)); (c.pedidos||[]).forEach(function(p){ if(p&&p.pay&&p.pay.comprovante) p.pay.comprovante='#'; }); (c.clientes||[]).forEach(function(cl){ if(cl&&cl.foto) cl.foto=''; }); return c; }catch(e){ return s; }
}
function save(cfg){
  if(PREVIEW) return Promise.resolve(true);
  try{ localStorage.setItem(LSKEY, JSON.stringify(cacheLeve_(S))); }catch(e){}   // cache local best-effort: se estourar a cota, NÃO derruba o resto
  persistLocal();                                                                 // SACOLA + perfil do cliente (crítico: SEMPRE grava)
  if(CLOUD && APP_MODE!=='admin') return Promise.resolve(true);                   // cliente NUNCA grava o estado geral (só o servidor e o painel logado)
  if(CLOUD) return cloudPush(cfg);                                                // devolve a promessa: dá pra ESPERAR o salvamento (ex.: antes de imprimir)
  marcarRev(); return Promise.resolve(true);
}
// saveCfg = salva uma mudança de CARDÁPIO/LOJA (produtos, categorias, promoções, horário, pix, marca).
// Sem isso, o servidor preserva a config e um push de pedido de outro aparelho reverteria a mudança.
// saveCfg: mudança de CARDÁPIO/LOJA empurra só o cardápio (leve, ~15KB) pelo canal /cardapio — rápido e chega no cliente na hora.
function saveCfg(){
  if(PREVIEW) return Promise.resolve(true);
  try{ localStorage.setItem(LSKEY, JSON.stringify(cacheLeve_(S))); }catch(e){}
  persistLocal();
  if(CLOUD && APP_MODE!=='admin') return Promise.resolve(true);
  if(CLOUD) return pushCardapio();
  marcarRev(); return Promise.resolve(true);
}
function pushCardapio(){
  if(!CLOUD) return Promise.resolve(true);
  // v61: nunca grava o cardápio de reserva por cima do real (16/11: o painel gravou o de reserva antes de o cardápio carregar)
  if(!_cardDoServidor){ setTimeout(function(){ toast('NÃO SALVOU: aguarde o cardápio carregar do servidor e faça de novo','err'); },300); pullCardapio(); return Promise.resolve(false); }   // depois do aviso de quem chamou, pra ser o último na tela
  if(S.loja && S.loja.pausado && !pausaVale(S.loja)){ S.loja.pausado=false; delete S.loja.pausaAte; }   // pausa que já venceu não volta
  var body={produtos:S.produtos,categorias:S.categorias,loja:S.loja,promos:S.promos,bairros:S.bairros};
  _pushing++; _lastPushTs=Date.now();   // protege contra um pull concorrente reverter a mudança local
  function envia(){ return apiCall('PUT','/cardapio',body,true).then(function(res){ var r=res.json;
    if(res.status===409){ _cardRev=null; _cardDoServidor=false; return 'velho'; }   // servidor recusou: este aparelho está com o cardápio velho
    if(res.status>=200&&res.status<300&&r&&r.ok){ if(r.cardRev!=null)_cardRev=r.cardRev; if(Array.isArray(r.produtos)) S.produtos=r.produtos; if(Array.isArray(r.promos)) S.promos=r.promos;   // fotos voltam como arquivo (/fotos/...)
      if(r.loja&&S.loja){ S.loja.pausado=!!r.loja.pausado; if(r.loja.pausaAte) S.loja.pausaAte=r.loja.pausaAte; else delete S.loja.pausaAte; }
      return true; } return false; }); }
  return envia().then(function(ok){ return ok==='velho'?ok:(ok?true:envia()); }).catch(function(){ return false; })
    .then(function(v){ _pushing=Math.max(0,_pushing-1);
      if(v==='velho'){ toast('NÃO SALVOU: o cardápio deste aparelho estava desatualizado. Recarregando: confira e faça a mudança de novo.','err'); pullCardapio(); return false; }
      return v; });  // 1 retry
}
// Canal leve do cardápio: o cliente (e o painel) acompanham só o cardápio pra ver esgotado/disponível NA HORA, sem baixar os pedidos.
function pullCardapio(){
  if(!CLOUD) return Promise.resolve();
  if(_pushing>0) return Promise.resolve();
  var t0=Date.now();                         // marca o início: se um push começar no meio, este pull está velho
  return apiGet('/cardapio/rev').then(function(r){
    if(_pushing>0 || _lastPushTs>t0) return; // alguém salvou enquanto eu checava -> não reverter
    var mudouLoja=aplicarStatusLoja_(r);    // aberto/fechado/pausa chegam aqui, sem depender do cardápio inteiro
    var cr=r&&r.cardRev;
    if(cr==null || cr===_cardRev){ if(mudouLoja) render(); return; }   // cardápio não mudou -> não baixa
    return apiGet('/cardapio').then(function(c){
      if(_pushing>0 || _lastPushTs>t0) return;   // idem: nunca sobrescrever uma mudança local recém-salva
      if(!c||!Array.isArray(c.produtos)) return;
      _cardRev=c.cardRev; _cardDoServidor=true;
      if(c.termosVersao) S.termosVersao=c.termosVersao;
      S.produtos=c.produtos;
      if(Array.isArray(c.categorias)&&c.categorias.length) S.categorias=c.categorias;
      if(c.loja&&c.loja.nome) S.loja=c.loja;
      if(Array.isArray(c.promos)) S.promos=c.promos;
      if(Array.isArray(c.bairros)) S.bairros=c.bairros;
      garantirEstado_();
      try{ localStorage.setItem(LSKEY, JSON.stringify(cacheLeve_(S))); }catch(e){}
      render();
    });
  });
}

/* ---- conta do cliente (login por WhatsApp, tabela 'clientes' no Supabase) ---- */
function normWhats(t){ return String(t||'').replace(/\D/g,''); }
function normNome(s){ return String(s||'').toLowerCase().trim().replace(/\s+/g,' ').normalize('NFD').replace(/[\u0300-\u036f]/g,''); }
function estaLogado(){ return !!(typeof UI!=='undefined' && UI.me && telValido(UI.me.tel) && (UI.me.nome||'').trim()); }
// Entrar/Cadastrar no SERVIDOR (WhatsApp + nome). Devolve {ok, token, cliente} ou {erro}. Guarda o token deste WhatsApp.
function cliLoginServidor_(whats,nome){
  return apiCall('POST','/cliente/login',{whats:whats,nome:nome},false).then(function(r){
    if(r.status===200 && r.json && r.json.token){ try{ localStorage.setItem(CLITOKKEY, JSON.stringify({w:telDig(whats),t:r.json.token})); }catch(e){} if(r.json.cliente) contaDoServidor_(r.json.cliente); return {ok:true,novo:!!r.json.novo,cliente:r.json.cliente||{}}; }
    return {ok:false,erro:(r.json&&r.json.error)||(r.status===0?'sem_rede':'falha'),status:r.status};
  });
}
// garante o token do WhatsApp do pedido (já logado com esse número = não chama o servidor)
var _tokEmAndamento={};
function garantirTokenCliente_(whats,nome){
  var s=cliTok_(), w=telDig(whats);
  if(s && s.w===w) return Promise.resolve({ok:true});
  if(!_tokEmAndamento[w]) _tokEmAndamento[w]=cliLoginServidor_(whats,nome).then(function(g){ delete _tokEmAndamento[w]; return g; });   // 1 login por vez
  return _tokEmAndamento[w];
}
function msgErroLoginCli_(e){
  if(e==='nome_diferente') return 'Esse WhatsApp já tem cadastro em outro nome. Use o mesmo nome completo do cadastro.';
  if(e==='muitas_tentativas') return 'Muitas tentativas seguidas. Aguarde alguns minutos e tente de novo.';
  if(e==='sem_rede') return 'Sem conexão. Confira a internet e tente de novo.';
  if(e==='whats_invalido') return 'Digite um WhatsApp válido com DDD';
  if(e==='nome_invalido') return 'Digite seu nome completo (nome e sobrenome)';
  return 'Não consegui entrar agora. Tente de novo em instantes.';
}
function cloudCliUpsert(){
  if(APP_MODE==='admin' || !CLOUD || !estaLogado()) return;
  var me=UI.me;
  garantirTokenCliente_(me.tel,me.nome).then(function(g){ if(g.ok) apiPut('/cliente',{nome:me.nome||'',enderecos:me.enderecos||[]}).then(function(r){ if(r&&r.cliente){ contaDoServidor_(r.cliente); persistLocal(); } }); });
}
function refreshCliente(){
  if(APP_MODE==='admin' || !CLOUD || !estaLogado()) return;   // v7: o painel nunca mexe na conta do cliente (era isso que deslogava o painel no Alt+Tab e ao escolher foto)
  garantirTokenCliente_(UI.me.tel,UI.me.nome).then(function(g){ return g.ok ? apiGet('/cliente/me',true) : null; }).then(function(cli){
    if(!cli) return;
    var ae=(typeof document!=='undefined')&&document.activeElement;
    if(ae&&ae.tagName&&/^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return; // nao atrapalha quem digita
    if(Array.isArray(cli.enderecos)) UI.me.enderecos=cli.enderecos;
    if(cli.nome && !(UI.me.nome||'').trim()) UI.me.nome=cli.nome;
    contaDoServidor_(cli);
    persistLocal(); render(); talvezPedirTermos_(false);
  });
}
function marcarRev(){ try{ lastRev=String(Date.now())+'-'+Math.floor(Math.random()*1e6); localStorage.setItem(REVKEY,lastRev); if(bc){ try{ bc.postMessage(lastRev); }catch(e){} } }catch(e){} }
function reloadShared(){ if(PREVIEW) return false; try{ var raw=localStorage.getItem(LSKEY); if(raw){ var s=JSON.parse(raw); if(s&&s.produtos){ S=s; if(!S.promos)S.promos=[]; return true; } } }catch(e){} return false; }
function syncCheck(){
  var ae=(typeof document!=='undefined')&&document.activeElement;
  if(ae && ae.tagName && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return; // não interrompe quem está digitando
  var rev; try{ rev=localStorage.getItem(REVKEY); }catch(e){ return; }
  if(rev && rev!==lastRev){ lastRev=rev; if(reloadShared()) render(); }
}
function load(){
  var had=false;
  if(!PREVIEW){ try{ var raw=localStorage.getItem(LSKEY);
    if(raw && raw.length>450000){ try{ localStorage.removeItem(LSKEY); }catch(_){ } raw=null; }  // cache local ANTIGO e gigante (com imagens) trava o celular -> descarta; a nuvem repovoa leve
    if(raw){ var s=JSON.parse(raw); if(s&&s.produtos){ S=s; if(!S.promos)S.promos=[]; had=true; } } }catch(e){ try{ localStorage.removeItem(LSKEY); }catch(_){ } } }
  try{ var m=localStorage.getItem(MEKEY); if(m){ var mm=JSON.parse(m); if(mm&&typeof mm==='object') UI.me=mm; } }catch(e){}
  if(APP_MODE!=='admin'){ try{ var ck=localStorage.getItem(CARTKEY); if(ck){ var ct=JSON.parse(ck); if(Array.isArray(ct)) UI.cart=ct; } }catch(e){} }
  garantirEstado_();
  if(APP_MODE!=='admin' && had) limparDadosAlheios_();
  return had;
}
// PRIVACIDADE: o cache antigo (até v54) guardava os pedidos e clientes de TODO MUNDO no celular do cliente.
// No app do cliente fica só o cardápio + os pedidos DELE.
function limparDadosAlheios_(){
  try{
    var meDig=telDig(UI.me&&UI.me.tel);
    S.pedidos=meDig?(S.pedidos||[]).filter(function(p){ return p&&telDig(p.tel)===meDig; }):[];
    S.clientes=[]; S.audit=[]; S.equipe=[];
    garantirEstado_();
    localStorage.setItem(LSKEY, JSON.stringify(cacheLeve_(S)));
  }catch(e){}
}

/* lookups */
function prod(id){ for(var i=0;i<S.produtos.length;i++) if(S.produtos[i].id===id) return S.produtos[i]; return null; }
function order(id){ for(var i=0;i<S.pedidos.length;i++) if(S.pedidos[i].id===id) return S.pedidos[i]; return null; }
function bairro(n){ for(var i=0;i<S.bairros.length;i++) if(S.bairros[i].nome===n) return S.bairros[i]; return null; }
function cat(id){ return S.categorias.filter(function(x){return x.id===id;})[0]; }
function catNome(id){ var c=cat(id); return c?c.nome:id; }
function catsOrd(){ return S.categorias.slice().sort(function(a,b){return a.ordem-b.ordem;}); }
// GARANTIA DE ESTADO: se qualquer campo faltar (nuvem incompleta, estado antigo), cai no default.
// Sem isto, uma lista faltando (ex.: S.audit) estoura no meio de uma ação e ABORTA o resto dela
// (foi o que quebrou o botão de esgotado: o audit estourava antes do save, então nada ia pro servidor).
function garantirEstado_(){
  try{
    if(!S||typeof S!=='object') return;
    ['audit','bairros','promos','pedidos','clientes','produtos','categorias','equipe'].forEach(function(k){ if(!Array.isArray(S[k])) S[k]=[]; });
    if(!S.loja||typeof S.loja!=='object') S.loja={};
  }catch(e){}
}
function audit(act,target){
  try{
    if(!Array.isArray(S.audit)) S.audit=[];
    S.audit.unshift({t:nowHM(),who:(UI.adm&&UI.adm.user)?UI.adm.user.nome:'Sistema',act:act,target:target||''});
    if(S.audit.length>60)S.audit.pop();
  }catch(e){}   // auditoria NUNCA pode derrubar a ação do usuário
}
function upsertCliente(tel,nome,addr){
  var c=S.clientes.filter(function(x){return x.tel===tel;})[0];
  if(!c){ c={id:uid('c'),tel:tel,nome:nome,enderecos:[],criadoEm:hoje(),bloq:false,obsInterna:''}; S.clientes.push(c); }
  if(nome) c.nome=nome;
  if(addr&&addr.end){ var ex=c.enderecos.filter(function(e){return e.end===addr.end;})[0]; if(!ex) c.enderecos.push(addr); }
  return c;
}
function diaBR_(iso){ if(!iso) return ''; var d=new Date(iso); return isNaN(d)?String(iso):d.toLocaleDateString('pt-BR'); }
function clienteStats(tel){
  var ps=S.pedidos.filter(function(p){return p.tel===tel;});
  var concl=ps.filter(function(p){return p.status==='concluido';});
  var gasto=concl.reduce(function(a,p){return a+p.total;},0);
  return {total:ps.length, concl:concl.length, gasto:gasto, ticket:concl.length?gasto/concl.length:0, ultimo:ps[0]};
}
function isAdmin(){ return UI.adm.user && UI.adm.user.papel==='admin'; }
function telValido(t){ return String(t||'').replace(/\D/g,'').length>=10; }

/* ---- horário de funcionamento (aberto/fechado automático, fuso de Breu Branco/PA) ---- */
var DEFAULT_JANELAS=[['08:00','20:00']];          // loja/retirada
var DEFAULT_JANELA_ENTREGA=['14:30','19:30'];      // entregas (os donos podem mudar no painel)
function janelaEntrega(){ var j=S.loja&&S.loja.janelaEntrega; return (j&&j.length===2)?j:DEFAULT_JANELA_ENTREGA; }
/* dias da semana (0=dom ... 6=sáb). Pedido dos donos (17/12/2026): loja e entregas de SEGUNDA A SÁBADO, DOMINGO FECHADO.
   Os donos mudam no painel: Horários (diasLoja) e Entregas (diasEntrega). O servidor confere de novo. */
var DEFAULT_DIAS_LOJA=[1,2,3,4,5,6], DEFAULT_DIAS_ENTREGA=[1,2,3,4,5,6];
var NOMES_DIA=['domingo','segunda','terça','quarta','quinta','sexta','sábado'];
function diasValidos_(d,padrao){
  if(Array.isArray(d)){ var v=d.map(Number).filter(function(n,i,a){ return n>=0&&n<=6&&Math.floor(n)===n&&a.indexOf(n)===i; }).sort(); if(v.length) return v; }
  return padrao;
}
function diasLoja(){ return diasValidos_(S.loja&&S.loja.diasLoja, DEFAULT_DIAS_LOJA); }
function diasEntrega(){ var l=diasLoja(); return diasValidos_(S.loja&&S.loja.diasEntrega, DEFAULT_DIAS_ENTREGA).filter(function(n){ return l.indexOf(n)>=0; }); }   // só entrega em dia que a loja abre
function lojaHoje_(){ return diasLoja().indexOf(diaSemanaLoja())>=0; }
function txtDiasEntrega(){ return txtDias_(diasEntrega()); }
function txtDias_(d){
  if(!d.length) return 'nenhum dia'; if(d.length===7) return 'todos os dias';
  var seg=d.map(function(n){ return (n+6)%7; }).sort();   // semana começando na segunda (0=seg ... 6=dom)
  var corrido=seg.every(function(n,i){ return i===0 || n===seg[i-1]+1; });
  var nome=function(k){ return NOMES_DIA[(k+1)%7]; };
  if(corrido && seg.length>=3) return 'de '+nome(seg[0])+' a '+nome(seg[seg.length-1]);
  var ns=seg.map(nome); return (ns.length>1? ns.slice(0,-1).join(', ')+' e '+ns[ns.length-1] : ns[0]);
}
function entregaHoje_(){ return diasEntrega().indexOf(diaSemanaLoja())>=0; }
function txtJanelaEntrega(){ var j=janelaEntrega(); var dias=txtDiasEntrega(); return (dias==='todos os dias'?'':dias+', ')+'das '+fmtHora(j[0])+' às '+fmtHora(j[1]); }
function hm(s){ var p=String(s||'0:0').split(':'); return (parseInt(p[0],10)||0)*60+(parseInt(p[1],10)||0); }
function janelasLoja(){ var j=S.loja&&S.loja.janelas; return (j&&j.length)?j:DEFAULT_JANELAS; }
function agoraMinLoja(){
  try{
    var s=new Intl.DateTimeFormat('en-GB',{timeZone:'America/Belem',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date());
    var p=s.split(':'); return (parseInt(p[0],10)||0)*60+(parseInt(p[1],10)||0);
  }catch(e){ var d=new Date(); return d.getHours()*60+d.getMinutes(); }
}
var DIAS_FECHADOS = [];               // dias fechados PONTUAIS (ISO, fuso Belém) — feriados/folgas avulsas. Ex.: '2026-12-25'.
function hojeISO_(){ try{ return new Intl.DateTimeFormat('en-CA',{timeZone:'America/Belem',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()); }catch(e){ var d=new Date(); return d.getFullYear()+'-'+('0'+(d.getMonth()+1)).slice(-2)+'-'+('0'+d.getDate()).slice(-2); } }
function diaSemanaLoja(){ try{ var s=new Intl.DateTimeFormat('en-US',{timeZone:'America/Belem',weekday:'short'}).format(new Date()); return {Sun:0,Mon:1,Tue:2,Wed:3,Thu:4,Fri:5,Sat:6}[s]; }catch(e){ return new Date().getDay(); } }
function fechadoHoje_(){ var d=hojeISO_(); var extra=(S.loja&&S.loja.fechadoDias)||[]; return DIAS_FECHADOS.indexOf(d)>=0 || extra.indexOf(d)>=0; }
/* 14/12/2026: a pausa manual vale só até o fim do turno (pausaAte, calculado pelo servidor) */
function pausaVale(l){ return !!(l && l.pausado && !(Number(l.pausaAte)>0 && Date.now()>=Number(l.pausaAte))); }
function horaPausa(l){ var t=Number(l&&l.pausaAte); if(!(t>0)) return 'o fim do turno'; try{ return new Intl.DateTimeFormat('pt-BR',{timeZone:'America/Belem',hour:'2-digit',minute:'2-digit'}).format(new Date(t)).replace(':00','h').replace(':','h'); }catch(e){ return 'o fim do turno'; } }
/* o que o SERVIDOR diz agora (vem no poll leve de 4s, sem fotos): manda no "aberto/fechado" do app,
   mesmo que o celular não consiga baixar o cardápio inteiro ou esteja com o relógio errado */
var _srvLoja=null;
function aplicarStatusLoja_(r){
  if(!r || typeof r.aberta!=='boolean') return false;
  var antes=lojaAberta(), pAntes=pausaVale(S.loja);
  var eAntes=entregaAberta();
  _srvLoja={aberta:r.aberta, entrega:(typeof r.entregaAberta==='boolean'?r.entregaAberta:null), t:Date.now()};
  if(S.loja && typeof r.pausado==='boolean'){ S.loja.pausado=r.pausado; if(r.pausado&&r.pausaAte) S.loja.pausaAte=r.pausaAte; else delete S.loja.pausaAte; }
  return antes!==lojaAberta() || pAntes!==pausaVale(S.loja) || eAntes!==entregaAberta();
}
/* entrega aberta agora? (só das 14h30 às 19h30 e se a loja não pausou as entregas). O servidor confere de novo no pedido. */
function entregaAberta(){
  if(PERMITIR_PEDIDO_SEMPRE && APP_MODE!=='admin') return true;
  if(!lojaAberta()) return false;
  if(_srvLoja && _srvLoja.entrega!==null && Date.now()-_srvLoja.t<60000) return _srvLoja.entrega;
  if(S.loja && S.loja.entregaPausada) return false;
  if(!entregaHoje_()) return false;   // sábado e domingo: só retirada
  var j=janelaEntrega(), m=agoraMinLoja();
  return m>=hm(j[0]) && m<hm(j[1]);
}
/* loja fechada no aparelho? confere com o servidor antes de barrar o cliente (se o servidor diz aberta, segue) */
function seFechado_(acao,d,t){
  if(lojaAberta()) return false;
  apiGet('/cardapio/rev').then(function(r){
    aplicarStatusLoja_(r);
    if(r && r.aberta===true && H[acao]) H[acao](d,t); else { render(); toast('Infelizmente estamos fechado no momento','err'); }
  },function(){ toast('Infelizmente estamos fechado no momento','err'); });
  return true;
}
function lojaAberta(){
  if(PERMITIR_PEDIDO_SEMPRE && (typeof APP_MODE==='undefined' || APP_MODE!=='admin')) return true; // teste: cliente sempre pode pedir
  if(_srvLoja && Date.now()-_srvLoja.t<60000) return _srvLoja.aberta;   // resposta do servidor de até 1 min atrás
  var l=S.loja||{};
  if(pausaVale(l)) return false;
  if(!lojaHoje_()) return false;   // domingo (dia sem funcionamento) -> não finaliza pedido
  if(fechadoHoje_()) return false;   // dia fechado pontual (feriado/folga) -> igual fora do horário
  var m=agoraMinLoja(), js=janelasLoja();
  for(var i=0;i<js.length;i++){ var a=hm(js[i][0]), b=hm(js[i][1]);
    if(a<=b){ if(m>=a&&m<b) return true; } else { if(m>=a||m<b) return true; } }
  return false;
}
function fmtHora(s){ var p=String(s).split(':'); var mm=p[1]||'00'; return mm==='00'?(parseInt(p[0],10)+'h'):(parseInt(p[0],10)+'h'+mm); }
function fmtJanelas(js,dias){ js=js||janelasLoja(); var t=txtDias_(dias||diasLoja()); t=t.replace(/^de /,''); t=t.charAt(0).toUpperCase()+t.slice(1);
  return t+' · '+(js.length===1? fmtHora(js[0][0])+' às '+fmtHora(js[0][1]) : js.map(function(w){return fmtHora(w[0])+'-'+fmtHora(w[1]);}).join(' e ')); }
var _lastOpen=null;
function clockWatch(){ try{ var o=lojaAberta(); if(_lastOpen===null){ _lastOpen=o; } else if(o!==_lastOpen){ _lastOpen=o; render(); } }catch(e){} }
function descontoValor(sub){ return UI.cupom&&UI.cupom.pct ? Math.round(sub*UI.cupom.pct*100)/100 : 0; }
function waLink(tel,msg){ return 'https://wa.me/55'+String(tel).replace(/\D/g,'')+(msg?'?text='+encodeURIComponent(msg):''); }
var FEIJOES=[];
function trocoInfo(o){
  var t=parseFloat(String((o&&o.pay&&o.pay.troco)||'').replace(',','.'))||0;
  var dev=(t>0 && t>=(o.total||0)) ? (t-(o.total||0)) : 0;
  return { para:t, dev:dev };
}
/* ============================ RENDER / DISPATCH ============================ */
function ehNoite(){ return agoraMinLoja() >= 1080; }   // 18:00 em diante = jantar (preço de noite)
function varPreco(v){ return v ? (Number(v.preco)||0) : 0; }   // Gordinha: um preço só o dia todo
/* ---- ACOMPANHAMENTOS DO DIA (v56): o que vai no "Completo" vem da categoria interna do painel (botões Almoço e Janta) ---- */
var CAT_ACOMP_DIA='acompdia';
function catInterna_(id){ var c=cat(id); return id===CAT_ACOMP_DIA || !!(c&&c.interna); }   // categoria que só o painel do dono vê
function ehFeijao_(n){ return /feij/i.test(String(n||'')); }
// v60: arroz também é escolha (Arroz branco ou Baião de dois). O baião só fica ligado na janta, pelo botão do painel.
function ehArroz_(n){ return /^\s*arroz|bai[aã]o/i.test(String(n||'')); }
// lista do período atual (almoço até 17h59, janta das 18h em diante). null = categoria ainda não existe -> vale o texto fixo antigo
function acompDia_(){
  var itens=(S.produtos||[]).filter(function(p){ return p.cat===CAT_ACOMP_DIA; }).sort(function(a,b){ return (a.ordem||0)-(b.ordem||0); });
  if(!itens.length) return null;
  var per=ehNoite()?'janta':'almoco';
  var on=itens.filter(function(p){ return !!p[per]; }).map(function(p){ return String(p.nome||'').trim(); });
  return { lista:on.filter(function(n){ return !ehFeijao_(n) && !ehArroz_(n); }), arrozes:on.filter(ehArroz_), feijoes:on.filter(ehFeijao_), periodo:per };
}
// o que acompanha uma opção: o Completo do espetinho (v.feijao) segue a lista do dia; as demais usam o texto fixo do produto
function inclusosDe_(v){
  var d=(v&&v.feijao)?acompDia_():null;
  if(d) return { lista:d.lista, arrozes:d.arrozes, feijoes:d.feijoes, dia:true };
  return { lista:(v&&v.inclui)||[], arrozes:[], feijoes:(v&&v.feijao)?(ehNoite()?[FEIJOES[0]]:FEIJOES.slice()):[], dia:false };
}
function feijaoEscolhido_(inc){ if(!inc||!inc.feijoes.length) return null; return inc.feijoes.indexOf(pdSel.feijao)>=0 ? pdSel.feijao : inc.feijoes[0]; }
function arrozEscolhido_(inc){ if(!inc||!inc.arrozes||!inc.arrozes.length) return null; return inc.arrozes.indexOf(pdSel.arroz)>=0 ? pdSel.arroz : inc.arrozes[0]; }
function normalizarCardapio(s){
  if(!s||!s.produtos) return;
  s.produtos.forEach(function(p){
    if(!Array.isArray(p.variacoes)) p.variacoes=[];
    if(!Array.isArray(p.grupos)) p.grupos=[];
    if(p.sabores && !Array.isArray(p.sabores)) p.sabores=[];
  });
}
function render(){
  normalizarCardapio(S);
  var app=$('app');
  if(UI.app==='admin') app.innerHTML=viewAdmin();
  else app.innerHTML=viewCliente();
}
var H={};
function on(a,fn){ H[a]=fn; }
// v15 (27/12): nas telas de login (cliente e painel) a tecla Enter/"Ir" do teclado envia o login.
// Com a tela travada no celular, o teclado aberto pode cobrir o botão Entrar.
// Enter num campo com outro campo ainda vazio depois dele: pula pra esse campo; com tudo preenchido: entra.
document.addEventListener('keydown',function(e){
  if(e.key!=='Enter' && e.keyCode!==13) return;
  var t=e.target; if(!t || t.tagName!=='INPUT' || !t.closest) return;
  var tela=t.closest('.lg2'); if(!tela) return;
  var campos=[].slice.call(tela.querySelectorAll('.lg2-card input')), i=campos.indexOf(t);
  var vazio=campos.slice(i+1).filter(function(c){ return !String(c.value||'').trim(); })[0];
  e.preventDefault();
  if(vazio){ vazio.focus(); return; }
  var b=tela.querySelector('[data-action="cli-login"],[data-action="adm-login"]');
  if(b) b.click();
});
document.addEventListener('click',function(e){
  var t=e.target.closest('[data-action]'); if(!t) return;
  var a=t.getAttribute('data-action'); if(!H[a]) return;
  e.preventDefault(); H[a](t.dataset, t, e);
});
document.addEventListener('input',function(e){
  var t=e.target.closest('[data-oninput]'); if(!t) return;
  var a=t.getAttribute('data-oninput'); if(H[a]) H[a](t.dataset,t,e);
});
function toast(msg,kind){
  var r=$('toast-root'); var d=document.createElement('div');
  d.className='toast '+(kind||''); d.textContent=msg; r.appendChild(d);
  setTimeout(function(){ d.style.opacity='0'; d.style.transition='.3s'; setTimeout(function(){ d.remove(); },300); },2400);
}
function modal(html,center){
  var r=$('modal-root');
  r.innerHTML='<div class="modal-bg" data-action="close-modal"></div><div class="modal'+(center?' center':'')+'">'+
    (center?'':'<div class="modal-grip"></div>')+'<button class="modal-x" data-action="close-modal" aria-label="Fechar">'+ic('x')+'</button>'+html+'</div>';
  r.hidden=false;
}
function closeModal(){ var r=$('modal-root'); r.hidden=true; r.innerHTML=''; }
on('close-modal',closeModal);
function confirmar(titulo,texto,acaoLabel,cb,perigo){
  modal('<h2>'+esc(titulo)+'</h2><p style="color:var(--text2)">'+esc(texto)+'</p>'+
    '<div class="sticky-cta"><button class="btn '+(perigo?'btn-red':'btn-primary')+' btn-block" id="cf-ok">'+esc(acaoLabel)+'</button>'+
    '<button class="btn btn-ghost btn-block" style="margin-top:8px" data-action="close-modal">Voltar</button></div>',true);
  $('cf-ok').onclick=function(){ closeModal(); cb(); };
}

/* ============================================================================
   APP DO CLIENTE
   ============================================================================ */
function cliLogin(){
  var L=UI.login||{};
  return loginMoldura_('cli','<h1>Gordinha Confeitaria</h1>',
    '<div class="lg2-head"><div class="lg2-ht"><h2>Acesse sua conta</h2><p class="lg2-sub">Seu nome e WhatsApp, sem senha.</p></div></div>'+
    '<div class="field"><label>'+ic('user')+' Nome completo</label><input data-oninput="cli-login-f" data-k="nome" value="'+esc(L.nome||'')+'" placeholder="Nome e sobrenome" autocomplete="name" enterkeyhint="next"></div>'+
    '<div class="field"><label>'+ic('chat')+' WhatsApp</label><input inputmode="tel" data-oninput="cli-login-f" data-k="whats" value="'+esc(L.whats||'')+'" placeholder="(94) 9...." autocomplete="tel" enterkeyhint="go"></div>'+
    '<button class="btn btn-primary btn-block btn-lg" data-action="cli-login">Entrar / Cadastrar '+ic('arrow')+'</button>'+
    '<p class="lg2-fine">Ao entrar, você concorda em receber avisos do seu pedido pelo WhatsApp.</p>');
}
function viewCliente(){
  if(!estaLogado()) return cliLogin();
  var s=UI.cli.screen, body;
  if(s==='home') body=cliHome();
  else if(s==='carrinho') body=cliCarrinho();
  else if(s==='receber') body=cliReceber();
  else if(s==='endereco') body=cliEndereco();
  else if(s==='dados') body=cliDados();
  else if(s==='pagamento') body=cliPagamento();
  else if(s==='enviando') body=cliEnviando();
  else if(s==='confirmado') body=cliConfirmado();
  else if(s==='track') body=cliTrack();
  else if(s==='pedidos') body=cliPedidos();
  else if(s==='perfil') body=cliPerfil();
  else body=cliHome();
  var showTabs = ['home','carrinho','pedidos','perfil'].indexOf(s)>=0;
  var showCartFab = s==='home' && cartCount()>0;
  return '<div class="stage cli">'+cliTop(s)+'<div class="scroll">'+body+'</div>'+
    (showCartFab?cartFab():'')+(showTabs?cliTabs(s):'')+'</div>';
}
var CLI_TABS=[['home','cardapio','Cardápio'],['carrinho','bag','Sacola'],['pedidos','receipt','Pedidos'],['perfil','user','Perfil']];
function cliTop(cur){
  var l=S.loja, navCur=(['home','carrinho','pedidos','perfil'].indexOf(cur)>=0)?cur:'home';
  var nav=CLI_TABS.map(function(t){ var b=(t[0]==='carrinho'&&cartCount()>0)?'<span class="dn-badge">'+cartCount()+'</span>':'';
    return '<button class="dn-item'+(navCur===t[0]?' on':'')+'" data-action="cli-go" data-s="'+t[0]+'">'+ic(t[1])+'<span>'+t[2]+'</span>'+b+'</button>'; }).join('');
  return '<div class="topbar'+(cur==='home'?' tb-home':'')+'"><img class="logo" src="assets/logo-gordinha.jpg" alt="Gordinha Confeitaria">'+
    '<div class="tb-id"><div class="tb-tt">'+esc(l.nome)+'</div>'+
    '<div class="tb-sub"><span class="dot '+(lojaAberta()?'on':'off')+'"></span>'+(lojaAberta()?'Aberto agora':'Fechado agora')+'</div></div>'+
    '<nav class="desktop-nav">'+nav+'</nav>'+
    '<div class="tb-right"><button class="iconbtn" data-action="cli-go" data-s="perfil" aria-label="Meu perfil">'+(UI.me.foto?'<img class="ava-mini" src="'+esc(UI.me.foto)+'" alt="">':ic('user'))+'</button></div></div>';
}
function cliTabs(cur){
  return '<div class="tabbar">'+CLI_TABS.map(function(t){ var b=(t[0]==='carrinho'&&cartCount()>0)?'<span class="tbadge">'+cartCount()+'</span>':'';
    return '<button class="tab '+(cur===t[0]?'on':'')+'" data-action="cli-go" data-s="'+t[0]+'" aria-label="'+t[2]+'"><span class="ti">'+ic(t[1])+'</span>'+t[2]+b+'</button>'; }).join('')+'</div>';
}
function cartFab(){ return '<button class="cartfab" data-action="cli-go" data-s="carrinho"><span class="cf-count">'+cartCount()+'</span> Ver sacola<span class="cf-total">'+money(cartSubtotal())+'</span></button>'; }

/* Início / cardápio */
function cliHome(){
  var l=S.loja;
  var h='<div class="hero"><div class="hero-tx"><div class="eyebrow">'+ic('pin')+' Breu Branco / PA</div>'+
     '<h1>'+esc(l.nome)+'</h1><p>Bolos no pote, fatias, doces e salgados. Retire na loja ou receba em casa.</p>'+
     '<div class="storebar"><span class="dot '+(lojaAberta()?'on':'off')+'"></span>'+(lojaAberta()?'Aberto · '+esc(fmtJanelas()):'Fechado agora · '+esc(fmtJanelas()))+'</div></div>'+
     '<img class="hero-logo" src="assets/logo-gordinha.jpg" alt=""></div>';
  if(!lojaAberta()) h+='<div class="notice warn">'+ic('clock')+'<div>'+(lojaHoje_()?'A loja está <strong>fechada agora</strong>.':'<strong>Hoje a loja não abre.</strong>')+' Você pode ver o cardápio e montar o pedido; a finalização abre no horário: '+esc(fmtJanelas())+'.</div></div><div class="sp"></div>';
  else if(!entregaAberta()) h+='<div class="notice info">'+ic('delivery')+'<div>'+(entregaHoje_()?'':'<strong>Hoje não tem entrega.</strong> ')+'<strong>Entregas '+esc(txtJanelaEntrega())+'.</strong> Agora você já pode pedir para <strong>retirar na loja</strong>.</div></div><div class="sp"></div>';
  // encomendas e bolos personalizados: atendimento humano no WhatsApp (pedido dos donos)
  h+='<div class="encomenda"><div class="enc-ic">'+ic('gift')+'</div><div class="enc-b"><div class="enc-t">Bolo personalizado ou encomenda?</div>'+
     '<div class="enc-d">Fale com a gente no WhatsApp: a gente monta do seu jeito.</div></div>'+
     '<button class="btn btn-sm enc-btn" data-action="cli-encomenda">'+ic('chat')+' WhatsApp</button></div>';
  if(l.banner) h+='<div class="banner">'+ic('gift')+' '+esc(l.banner)+'</div>';
  var promos=(S.promos||[]).filter(function(p){return p.ativo;});
  if(promos.length){ h+='<div class="catlabel">Promoções</div><div class="promos">'+promos.map(promoCard_).join('')+'</div>'; }
  h+='<div class="search">'+ic('search')+'<input placeholder="Buscar no cardápio..." value="'+esc(UI.cli.q||'')+'" data-oninput="cli-search" aria-label="Buscar no cardápio"></div>';
  h+='<div class="cats" id="cli-cats">'+catsChips()+'</div>';
  h+='<div id="menu-list">'+menuInner()+'</div>';
  return h;
}
// v13 (27/12, pedido da Jô): produto ESGOTADO some do app do cliente (cardápio, busca e adicionais) e volta sozinho
// quando o produto é reativado. No painel ele continua aparecendo (com a etiqueta de esgotado) para a dona reativar.
function visivelCliente_(p){ return !!p && p.disp!=='oculto' && p.disp!=='esgotado' && !(cat(p.cat)&&cat(p.cat).oculta) && !catInterna_(p.cat); }
function catsChips(){
  var q=(UI.cli.q||'').trim();
  var comProd={}; S.produtos.forEach(function(p){ if(visivelCliente_(p)) comProd[p.cat]=1; });   // categoria sem nenhum produto à venda não aparece
  var catsVis=catsOrd().filter(function(c){return !c.oculta && !catInterna_(c.id) && comProd[c.id];});
  if(UI.cli.cat!=='Todos' && !catsVis.some(function(c){ return c.nome===UI.cli.cat; })) UI.cli.cat='Todos';   // a categoria escolhida esvaziou: volta pra Todos
  var cats=['Todos'].concat(catsVis.map(function(c){return c.nome;}));
  return cats.map(function(c){ return '<button class="chip '+((!q&&UI.cli.cat===c)?'on':'')+'" data-action="cli-cat" data-c="'+esc(c)+'">'+esc(c)+'</button>'; }).join('');
}
function menuInner(){
  var q=(UI.cli.q||'').trim().toLowerCase();
  var vis=S.produtos.filter(visivelCliente_);
  if(q){ vis=vis.filter(function(p){return (p.nome+' '+p.desc).toLowerCase().indexOf(q)>=0;});
    return vis.length? '<div class="grid">'+vis.map(prodCard).join('')+'</div>' : '<div class="empty">'+ic('search','big')+'Nada encontrado.</div>'; }
  var out='';
  catsOrd().forEach(function(c){
    if(c.oculta || catInterna_(c.id)) return;
    if(UI.cli.cat!=='Todos'&&UI.cli.cat!==c.nome) return;
    var items=vis.filter(function(p){return p.cat===c.id;}).sort(function(a,b){return a.ordem-b.ordem;});
    if(!items.length) return;
    out+='<div class="catlabel">'+esc(c.nome)+'</div><div class="grid">'+items.map(prodCard).join('')+'</div>';
  });
  return out||'<div class="empty">Sem produtos nesta categoria.</div>';
}
/* v8 (19/12): quantidade disponível. Vazio = sem limite. Cada pedido desconta no servidor; chegou a 0, esgota sozinho. */
function temEstoque(p){ return !!p && p.estoque!==null && p.estoque!==undefined && p.estoque!=='' && isFinite(Number(p.estoque)); }
function estoqueDe(p){ return temEstoque(p) ? Math.max(0,Math.floor(Number(p.estoque))) : null; }
var POUCAS_UNIDADES=5;
// v8b: quantidade também por SABOR (estoqueSab) e por OPÇÃO (variacao.estoque; o preço base usa estoqueBase)
function ctlQ(v){ return v!==null && v!==undefined && v!=='' && isFinite(Number(v)); }
function nQ(v){ return ctlQ(v) ? Math.max(0,Math.floor(Number(v))) : null; }
function qtdSab(p,s){ return nQ((p.estoqueSab||{})[s]); }
function qtdOpt(p,v){ return v ? (v._base ? nQ(p.estoqueBase) : nQ(v.estoque)) : null; }
function esgotadoPorEstoque(p){
  if(!p) return false; var z=function(x){ return ctlQ(x) && nQ(x)<=0; };
  if(temEstoque(p) && z(p.estoque)) return true;
  var sb=p.sabores||[]; if(sb.length && sb.every(function(x){ return z((p.estoqueSab||{})[x]); })) return true;
  var vs=(p.variacoes||[]).filter(Boolean); if(vs.length){ var o=vs.map(function(v){ return v.estoque; }); if(Number(p.preco)>0) o.unshift(p.estoqueBase); if(o.every(z)) return true; }
  return false;
}
function temQtdOpcoes(p){ return !!p && (Object.keys(p.estoqueSab||{}).length>0 || ctlQ(p.estoqueBase) || (p.variacoes||[]).some(function(v){ return v && ctlQ(v.estoque); })); }
function primeiroSaborDisp(p){ var l=p.sabores||[]; for(var i=0;i<l.length;i++){ if(qtdSab(p,l[i])!==0) return l[i]; } return l[0]||null; }
function primeiraOpcaoDisp(p,vars){ for(var i=0;i<vars.length;i++){ if(qtdOpt(p,vars[i])!==0) return i; } return 0; }
function tagRestam_(n){ return (n!=null && n>0 && n<=POUCAS_UNIDADES) ? ' <span class="tag tag-restam">'+(n===1?'Resta 1':'Restam '+n)+'</span>' : ''; }
function maxQtdSel_(p){
  var lim=[], n=estoqueDe(p); if(n!=null) lim.push(n);
  var sab=(p.sabores&&p.sabores.length)?(pdSel.sabor||primeiroSaborDisp(p)):null; if(sab){ var qs=qtdSab(p,sab); if(qs!=null) lim.push(qs); }
  var vars=pdVars(p); if(vars && vars[pdSel.varIdx]){ var qo=qtdOpt(p,vars[pdSel.varIdx]); if(qo!=null) lim.push(qo); }
  return lim.length ? Math.min.apply(null,lim) : null;
}
function ajustaQtdSel_(p){ var m=maxQtdSel_(p); if(m!=null && pdSel.qty>m) pdSel.qty=Math.max(1,m); }   // o cliente só vê "Restam N" quando é pouco (não expõe a produção do dia)
function restamTxt_(p){ var n=estoqueDe(p); return (n!=null && n>0 && n<=POUCAS_UNIDADES) ? (n===1?'Resta 1':'Restam '+n) : ''; }
function prodCard(p){
  var off=p.disp==='esgotado';
  var vs=pdVars(p), temVar=!!vs;
  var base=temVar?Math.min.apply(null,vs.map(function(v){return varPreco(v);})):p.preco;
  var priceLabel=temVar?'<span class="pfrom">a partir de </span>'+money(base):money(p.preco);
  return '<div class="prod'+(off?' off':'')+'" '+(off?'':'data-action="cli-prod" data-id="'+p.id+'"')+'>'+
    '<div class="pbody"><div class="pname">'+esc(p.nome)+'</div>'+
    (p.desc?'<div class="pdesc">'+esc(p.desc)+'</div>':'')+
    '<div class="pprice">'+priceLabel+(!off&&restamTxt_(p)?' <span class="tag tag-restam">'+restamTxt_(p)+'</span>':'')+'</div></div>'+
    '<div class="pthumb"><img class="pimg" src="'+esc(prodImg(p))+'" alt="">'+
    (off?'<span class="selo">Esgotado</span>':'<button class="padd" data-action="cli-prod" data-id="'+p.id+'" aria-label="Adicionar '+esc(p.nome)+'">'+ic('plus')+'</button>')+'</div></div>';
}

/* promoções / combos (v6, 18/12): o cliente toca no cartão, escolhe a quantidade e o combo vai para a sacola */
function promo(id){ return (S.promos||[]).filter(function(x){ return x.id===id; })[0]||null; }
function r2(n){ return Math.round((Number(n)||0)*100)/100; }
function promoItensTxt_(pr){ return (pr.itens||[]).map(function(i){ return ((Number(i.qty)||1)>1?(i.qty+'x '):'')+i.nome; }).filter(Boolean); }
function promoDe_(pr){   // "de R$ X": o valor que o dono digitou ou a soma dos produtos do combo
  if(Number(pr.precoDe)>0) return r2(pr.precoDe);
  var s=0, ok=true; (pr.itens||[]).forEach(function(i){ var p=i.prodId?prod(i.prodId):null; if(p&&Number(p.preco)>0) s+=Number(p.preco)*(Number(i.qty)||1); else ok=false; });
  return (ok&&s>0)?r2(s):0;
}
function promoImg_(pr){ return pr.foto ? fotoUrl(pr.foto) : ''; }
function promoCard_(pr){
  var de=promoDe_(pr), itens=promoItensTxt_(pr), img=promoImg_(pr);
  return '<div class="promo2" data-action="cli-promo" data-id="'+esc(pr.id)+'" role="button">'+
    (img?'<img class="promo2-img" src="'+esc(img)+'" alt="">':'<div class="promo2-img promo2-ph">'+ic('percent')+'</div>')+
    '<div class="promo2-b"><span class="promo2-tag">'+ic('percent')+' Promoção</span><div class="promo2-t">'+esc(pr.titulo)+'</div>'+
    (itens.length?'<div class="promo2-itens">'+itens.map(esc).join(' + ')+'</div>':(pr.desc?'<div class="promo2-itens">'+esc(pr.desc)+'</div>':''))+
    '<div class="promo2-pr">'+(de>r2(pr.preco)?'<span class="promo2-de">'+money(de)+'</span>':'')+'<span class="promo2-por">'+money(pr.preco)+'</span>'+
    '<span class="promo2-add">'+ic('plus')+'</span></div></div></div>';
}
var prSel=null;
function abrirPromo(id, editIdx){
  var pr=promo(id); if(!pr||!pr.ativo){ toast('Esta promoção terminou','info'); return; }
  prSel={id:id, qty:(editIdx!=null&&UI.cart[editIdx])?UI.cart[editIdx].qty:1, obs:(editIdx!=null&&UI.cart[editIdx])?(UI.cart[editIdx].obs||''):'', edit:editIdx!=null?editIdx:null};
  modal(promoHTML_(pr));
}
function promoHTML_(pr){
  var de=promoDe_(pr), itens=promoItensTxt_(pr), img=promoImg_(pr);
  return (img?'<img class="pd-img foto" src="'+esc(img)+'" alt="">':'')+
    '<span class="tag tag-promo">'+ic('percent')+' Promoção</span>'+
    '<div class="pd-name">'+esc(pr.titulo)+'</div>'+(pr.desc?'<div class="pd-desc">'+esc(pr.desc)+'</div>':'')+
    '<div class="pd-price">'+(de>r2(pr.preco)?'<span class="promo2-de">'+money(de)+'</span> ':'')+money(pr.preco)+'</div>'+
    (itens.length?'<div class="grp"><div class="grp-head"><strong>O combo tem</strong></div>'+itens.map(function(t){ return '<div class="opt sel nohover"><span class="ck">'+ic('check')+'</span><span class="oname">'+esc(t)+'</span></div>'; }).join('')+'</div>':'')+
    '<div class="field"><label>Alguma observação?</label><textarea data-oninput="promo-obs" placeholder="Ex.: sabor do bolo, sem calda, sem morango">'+esc(prSel.obs)+'</textarea></div>'+
    '<div class="sticky-cta"><div class="pd-cta"><div class="pd-qtyctl big"><button class="qtybtn sm" data-action="promo-qty" data-d="-1" aria-label="Menos">'+ic('minus')+'</button><span>'+prSel.qty+'</span><button class="qtybtn sm" data-action="promo-qty" data-d="1" aria-label="Mais">'+ic('plus')+'</button></div>'+
    '<button class="btn btn-primary btn-lg pd-add-btn" data-action="promo-add">'+(prSel.edit!=null?'Atualizar · ':'Adicionar · ')+money(r2(pr.preco)*prSel.qty)+'</button></div></div>';
}
function patchPromo_(){ var pr=prSel&&promo(prSel.id); if(!pr) return; var m=document.querySelector('#modal-root .modal'); if(!m) return;
  m.innerHTML='<div class="modal-grip"></div><button class="modal-x" data-action="close-modal" aria-label="Fechar">'+ic('x')+'</button>'+promoHTML_(pr); }

/* detalhe produto (modal) */
var pdSel;
// v6: com opções, o PREÇO BASE é a 1ª escolha (nome em "Nome do preço base" ou o nome do produto). Preço base 0 = só as opções.
function pdVars(p){ if(!(p.variacoes&&p.variacoes.length)) return null; var l=p.variacoes.slice(); if(Number(p.preco)>0) l.unshift({nome:p.nomeBase||p.nome,preco:Number(p.preco),inclui:[],_base:true}); return l; }
function abrirProduto(id, editIdx){
  var p=prod(id); if(!p) return;
  if(p.disp==='esgotado'){ toast(p.nome+' esgotou por hoje','info'); return; }   // v13: esgotado não abre (e nem aparece no cardápio)
  var vars=pdVars(p);
  if(editIdx!=null && UI.cart[editIdx]){ var it=UI.cart[editIdx];
    var vi = vars ? ((it.varBase||!it.varNome) ? 0 : Math.max(0, vars.map(function(v){return v._base?'\u0000':v.nome;}).indexOf(it.varNome))) : -1;
    pdSel={qty:it.qty, varIdx:vi, g:{}, obs:it.obs||'', edit:editIdx, feijao:it.feijao||null, arroz:it.arroz||null, sabor:it.sabor||null};
    (p.grupos||[]).forEach(function(gr,gi){ pdSel.g[gi]={}; gr.itens.forEach(function(gt,ii){ var f=(it.adics||[]).filter(function(a){return a.nome===gt.nome;})[0]; if(f) pdSel.g[gi][ii]=f.qty; }); });
  } else { pdSel={qty:1, varIdx: vars?primeiraOpcaoDisp(p,vars):-1, g:{}, obs:'', edit:null, feijao:null, arroz:null, sabor:null}; }
  UI._pdId=id; modal(pdHTML(p));
}
function pdBase(p){ var vars=pdVars(p); return vars ? varPreco(vars[pdSel.varIdx]) : p.preco; }
function pdAdicTotal(p){ var t=0; (p.grupos||[]).forEach(function(gr,gi){ var sel=pdSel.g[gi]||{}; gr.itens.forEach(function(it,ii){ if(adicEsgotado_(it.nome)) return; t+=(sel[ii]||0)*it.preco; }); }); return t; }
function pdTotal(p){ return (pdBase(p)+pdAdicTotal(p))*pdSel.qty; }
function grpSum(gi){ var sel=pdSel.g[gi]||{}, s=0; Object.keys(sel).forEach(function(k){ s+=sel[k]; }); return s; }
// adicional indisponível = existe um produto (acompanhamento) com o mesmo nome marcado como ESGOTADO no cardápio
function normAcomp_(s){ return foldAscii(String(s||'')).toLowerCase().trim(); }
function adicEsgotado_(nome){ var n=normAcomp_(nome); return (S.produtos||[]).some(function(p){ return p.cat!==CAT_ACOMP_DIA && p.disp==='esgotado' && normAcomp_(p.nome)===n; }); }
function pdHTML(p){
  var vars=pdVars(p), varSel = vars ? vars[pdSel.varIdx] : null;
  var h='<img class="pd-img'+(p.foto?' foto':'')+'" src="'+esc(prodImg(p))+'" alt="">'+   // v66: com foto, mostra a foto inteira (antes cortava em 210px de altura)
    '<div class="pd-name">'+esc(p.nome)+'</div>'+(p.desc?'<div class="pd-desc">'+esc(p.desc)+'</div>':'')+
    '<div class="pd-price">'+money(pdBase(p))+(restamTxt_(p)?' <span class="tag tag-restam">'+restamTxt_(p)+'</span>':'')+'</div>';
  if(vars){
    h+='<div class="grp"><div class="grp-head"><strong>Escolha uma opção</strong><span class="grp-max">obrigatório</span></div>'+
      vars.map(function(v,i){ var sel=pdSel.varIdx===i, q=qtdOpt(p,v);
        if(q===0) return '<div class="opt off"><span class="ck"></span><span class="oname">'+esc(v.nome)+' <span class="tag">esgotado</span></span><span class="oprice">'+money(varPreco(v))+'</span></div>';
        return '<div class="opt'+(sel?' sel':'')+'" data-action="pd-var" data-v="'+i+'"><span class="ck">'+(sel?ic('check'):'')+'</span><span class="oname">'+esc(v.nome)+tagRestam_(q)+'</span><span class="oprice">'+money(varPreco(v))+'</span></div>';
      }).join('')+'</div>';
    var inc=varSel?inclusosDe_(varSel):null, fsel=feijaoEscolhido_(inc), asel=arrozEscolhido_(inc);
    if(inc && (inc.lista.length || fsel || asel)){
      var acomp=(asel?[asel]:[]).concat(inc.lista, fsel?[fsel]:[]);
      h+='<div class="incl">'+ic('checkc')+'<div><strong>Acompanha:</strong> '+acomp.map(esc).join(', ')+'.</div></div>';
    }
    if(inc && inc.arrozes && inc.arrozes.length>1){   // v60: só pergunta quando há mais de um ligado (o baião de dois fica só na janta)
      h+='<div class="grp"><div class="grp-head"><strong>Escolha o arroz</strong><span class="grp-max">obrigatório</span></div>'+
        inc.arrozes.map(function(f){ var s=asel===f; return '<div class="opt'+(s?' sel':'')+'" data-action="pd-arroz" data-f="'+esc(f)+'"><span class="ck">'+(s?ic('check'):'')+'</span><span class="oname">'+esc(f)+'</span></div>'; }).join('')+'</div>';
    }
    if(inc && inc.feijoes.length>1){   // só pergunta o feijão quando há mais de um ligado no período (à noite costuma ser só o tropeiro)
      h+='<div class="grp"><div class="grp-head"><strong>Escolha o feijão</strong><span class="grp-max">obrigatório</span></div>'+
        inc.feijoes.map(function(f){ var s=fsel===f; return '<div class="opt'+(s?' sel':'')+'" data-action="pd-feijao" data-f="'+esc(f)+'"><span class="ck">'+(s?ic('check'):'')+'</span><span class="oname">'+esc(f)+'</span></div>'; }).join('')+'</div>';
    }
  }
  if(p.sabores && p.sabores.length){
    var ssel=pdSel.sabor||primeiroSaborDisp(p);
    h+='<div class="grp"><div class="grp-head"><strong>Escolha o sabor</strong><span class="grp-max">obrigatório</span></div>'+
      p.sabores.map(function(f){ var s=ssel===f, q=qtdSab(p,f);
        if(q===0) return '<div class="opt off"><span class="ck"></span><span class="oname">'+esc(f)+' <span class="tag">esgotado</span></span></div>';
        return '<div class="opt'+(s?' sel':'')+'" data-action="pd-sabor" data-f="'+esc(f)+'"><span class="ck">'+(s?ic('check'):'')+'</span><span class="oname">'+esc(f)+tagRestam_(q)+'</span></div>'; }).join('')+'</div>';
  }
  (p.grupos||[]).forEach(function(gr,gi){
    if(!gr.itens||!gr.itens.length) return;
    if(gr.itens.every(function(it){ return adicEsgotado_(it.nome); })) return;   // v13: grupo com todos os adicionais esgotados não aparece
    var sel=pdSel.g[gi]||{};
    h+='<div class="grp"><div class="grp-head"><strong>'+esc(gr.nome)+'</strong>'+(gr.max>0?'<span class="grp-max">escolha até '+gr.max+'</span>':'')+'</div>'+
      gr.itens.map(function(it,ii){ var q=sel[ii]||0;
        if(adicEsgotado_(it.nome)) return '';   // v13: adicional esgotado some (os outros mantêm o índice original, data-i)
        return '<div class="adrow"><div class="adrow-b"><div class="ad-n">'+esc(it.nome)+'</div><div class="ad-p">+ '+money(it.preco)+'</div></div>'+
          '<div class="pd-qtyctl"><button class="qtybtn sm" data-action="pd-adic" data-g="'+gi+'" data-i="'+ii+'" data-d="-1" aria-label="Menos"'+(q<=0?' disabled':'')+'>'+ic('minus')+'</button><span>'+q+'</span><button class="qtybtn sm" data-action="pd-adic" data-g="'+gi+'" data-i="'+ii+'" data-d="1" aria-label="Mais">'+ic('plus')+'</button></div></div>';
      }).join('')+'</div>';
  });
  h+='<div class="field"><label>Alguma observação?</label><textarea data-oninput="pd-obs" placeholder="Ex.: sem calda, sem morango, sem granulado">'+esc(pdSel.obs)+'</textarea></div>'+
    '<div class="sticky-cta"><div class="pd-cta"><div class="pd-qtyctl big"><button class="qtybtn sm" data-action="pd-qty" data-d="-1" aria-label="Menos">'+ic('minus')+'</button><span id="pd-qtyval">'+pdSel.qty+'</span><button class="qtybtn sm" data-action="pd-qty" data-d="1" aria-label="Mais">'+ic('plus')+'</button></div>'+
    '<button class="btn btn-primary btn-lg pd-add-btn" data-action="pd-add" data-id="'+p.id+'">'+(pdSel.edit!=null?'Atualizar · ':'Adicionar · ')+'<span id="pd-total">'+money(pdTotal(p))+'</span></button></div></div>';
  return h;
}

/* carrinho */
function cartCount(){ return UI.cart.reduce(function(a,i){return a+i.qty;},0); }
function cartSubtotal(){ return UI.cart.reduce(function(a,i){return a+i.preco*i.qty;},0); }
function itemLines(it){
  var lines=[];
  if(it.itensPromo&&it.itensPromo.length) lines.push(it.itensPromo.join(' + '));
  if(it.varNome) lines.push(it.varNome);
  if(it.arroz) lines.push(it.arroz);
  if(it.feijao) lines.push(it.feijao);
  if(it.sabor) lines.push(it.sabor);
  (it.adics||[]).forEach(function(a){ lines.push((a.qty>1?a.qty+'x ':'+ ')+a.nome); });
  if(it.obs) lines.push('Obs.: '+it.obs);
  return lines;
}
function itemDet(it){ return itemLines(it).join(' · '); }
function cliCarrinho(){
  if(!UI.cart.length) return '<div class="pagehead"><h2>Sua sacola</h2></div>'+
    '<div class="empty">'+ic('cart','big')+'Sua sacola está vazia.<br><button class="btn btn-outline btn-sm" style="margin-top:14px" data-action="cli-go" data-s="home">Ver cardápio</button></div>';
  var sub=cartSubtotal(), desc=descontoValor(sub);
  var h='<div class="pagehead cart-head"><h2>Sua sacola</h2><span class="cart-count">'+cartCount()+' item(ns)</span></div>';
  h+='<div class="cart-card">'+UI.cart.map(function(it,idx){
    var lines=itemLines(it).map(esc);
    return '<div class="citem2">'+
      '<img class="ci-img" src="'+esc(itemImg(it))+'" alt="" data-action="cart-edit" data-i="'+idx+'">'+
      '<div class="ci-main">'+(it.promoId?'<span class="tag tag-promo">'+ic('percent')+' Promoção</span>':'')+'<div class="ci-name" data-action="cart-edit" data-i="'+idx+'">'+esc(it.nome)+'</div>'+
      (lines.length?'<div class="ci-adds">'+lines.join('<br>')+'</div>':'')+
      '<div class="stepper"><button data-action="cart-dec" data-i="'+idx+'" aria-label="Menos">'+ic('minus')+'</button><span>'+it.qty+'</span><button data-action="cart-inc" data-i="'+idx+'" aria-label="Mais">'+ic('plus')+'</button></div></div>'+
      '<div class="ci-side"><div class="ci-price">'+money(it.preco*it.qty)+'</div><button class="ci-remove" data-action="cart-rm" data-i="'+idx+'">remover</button></div>'+
      '</div>';
  }).join('')+'</div>';
  h+='<div class="totbox"><div class="totrow"><span>Subtotal</span><span>'+money(sub)+'</span></div>'+
     (desc>0?'<div class="totrow"><span>Desconto ('+esc(UI.cupom.code)+')</span><span class="gold">- '+money(desc)+'</span></div>':'')+
     '<div class="totrow"><span>Entrega</span><span>no checkout</span></div>'+
     '<div class="totrow grand"><span>Total</span><strong>'+money(sub-desc)+'</strong></div></div>';
  if(S.loja.minPedido>0 && sub<S.loja.minPedido)
    h+='<div class="notice warn">'+ic('warn')+'<div>Pedido mínimo de '+money(S.loja.minPedido)+'. Faltam '+money(S.loja.minPedido-sub)+'.</div></div>';
  h+='<div class="sticky-cta"><button class="btn btn-primary btn-block btn-lg" data-action="cart-continuar">Continuar pedido</button></div>';
  return h;
}

/* como receber */
function cliReceber(){
  var ent=entregaAberta();
  return backCli('carrinho')+'<div class="pagehead"><h2>Como receber?</h2><p>Escolha entrega ou retirada na loja.</p></div>'+
    '<div class="bigopt'+(ent?'':' off')+'" data-action="chk-modo" data-m="delivery"><div class="bo-ic">'+ic('delivery')+'</div><div><div class="bo-t">Entrega</div><div class="bo-s">'+
      (ent?'Levamos até o seu endereço · taxa por bairro':(entregaHoje_()?'Indisponível agora':'Hoje não tem entrega')+' · entregas '+esc(txtJanelaEntrega()))+'</div></div></div>'+
    (S.loja.retirada!==false?'<div class="bigopt" data-action="chk-modo" data-m="retirada"><div class="bo-ic">'+ic('store')+'</div><div><div class="bo-t">Retirar na loja</div><div class="bo-s">'+esc(S.loja.endereco)+' · sem taxa</div></div></div>':'');
}
// pop-up pedido pelos donos: fora do horário de entrega, avisa e oferece a retirada
function avisoEntregaFechada_(){
  var motivo=(S.loja&&S.loja.entregaPausada)?'As entregas estão pausadas no momento.':(entregaHoje_()?'':'Hoje não tem entrega. ')+'As entregas funcionam '+txtJanelaEntrega()+'.';
  modal('<div class="center">'+ic('delivery','xl gold')+'<h2 style="margin-top:6px">Entregas indisponíveis</h2>'+
    '<p style="color:var(--text2)">'+esc(motivo)+'<br>Você pode fazer o pedido agora e <strong>retirar na loja</strong>.</p></div>'+
    '<div class="sticky-cta"><button class="btn btn-primary btn-block" data-action="chk-modo" data-m="retirada">'+ic('store')+' Retirar na loja</button>'+
    '<button class="btn btn-ghost btn-block" style="margin-top:8px" data-action="close-modal">Voltar</button></div>',true);
}

/* endereço */
function temBairros_(){ return Array.isArray(S.bairros) && S.bairros.length>0; }
function cliEndereco(){
  var c=UI.chk, salvos=(UI.me.enderecos||[]);
  var h=backCli('receber')+'<div class="pagehead"><h2>Endereço de entrega</h2><p>Preencha os campos marcados com *.</p></div>';
  if(salvos.length){
    h+='<div class="field"><label>Endereços salvos</label>'+salvos.map(function(e,i){
      return '<button class="bigopt'+((c.rua===e.rua&&c.numero===e.numero)?' sel':'')+'" data-action="chk-endsalvo" data-i="'+i+'"><div class="bo-ic">'+ic('pin')+'</div><div><div class="bo-t">'+esc(e.rua)+', '+esc(e.numero)+'</div><div class="bo-s">'+esc(e.bairro||'')+'</div></div></button>';
    }).join('')+'</div>';
  }
  var campoBairro = temBairros_()
    ? '<select data-oninput="chk-f" data-k="bairro" onchange="H[\'chk-bairro\']({},this)"><option value="">Escolha o bairro</option>'+S.bairros.map(function(b){ return '<option value="'+esc(b.nome)+'"'+(c.bairro===b.nome?' selected':'')+'>'+esc(b.nome)+' · '+money(b.taxa!=null?b.taxa:S.loja.taxaEntrega)+'</option>'; }).join('')+'</select>'
    : '<input data-oninput="chk-f" data-k="bairro" value="'+esc(c.bairro)+'" placeholder="Ex.: Novo Horizonte">';
  h+='<div class="card">'+
    '<div class="field"><label>Bairro *</label>'+campoBairro+'</div>'+
    '<div class="field"><label>Rua ou Avenida *</label><input data-oninput="chk-f" data-k="rua" value="'+esc(c.rua)+'" placeholder="Ex.: Rua Sebastião Camargo Corrêa"></div>'+
    '<div class="row2"><div class="field"><label>Número *</label><input inputmode="numeric" data-oninput="chk-f" data-k="numero" value="'+esc(c.numero)+'" placeholder="123"></div>'+
    '<div class="field"><label>Complemento</label><input data-oninput="chk-f" data-k="comp" value="'+esc(c.comp)+'" placeholder="Casa, apto (opcional)"></div></div>'+
    '<div class="field"><label>Ponto de referência *</label><input data-oninput="chk-f" data-k="ref" value="'+esc(c.ref)+'" placeholder="Ex.: perto da praça, portão azul"></div></div>';
  h+='<div class="totbox"><div class="totrow"><span>Taxa de entrega</span><strong class="gold" id="chk-taxa">'+(temBairros_()&&!bairro(c.bairro)?'escolha o bairro':money(chkTaxaDe_(c.bairro)))+'</strong></div>'+
     (S.loja.prazoEntrega?'<div class="totrow"><span>Prazo estimado</span><span>'+esc(S.loja.prazoEntrega)+'</span></div>':'')+'</div>';
  h+='<div class="sticky-cta"><button class="btn btn-primary btn-block btn-lg" data-action="chk-endok">Confirmar endereço</button></div>';
  return h;
}

/* dados */
function cliDados(){
  var c=UI.chk, back=c.modo==='delivery'?'endereco':'receber';
  var h=backCli(back)+'<div class="pagehead"><h2>Dados do pedido</h2></div>';
  h+='<div class="card"><div class="field"><label>Nome completo</label><input data-oninput="chk-f" data-k="nome" value="'+esc(c.nome||UI.me.nome||'')+'" placeholder="Seu nome"></div>'+
     '<div class="field"><label>WhatsApp</label><input inputmode="tel" data-oninput="chk-f" data-k="whats" value="'+esc(c.whats||UI.me.tel||'')+'" placeholder="(94) 9....."></div>'+
     '<div class="field"><label>Observação geral (opcional)</label><textarea data-oninput="chk-f" data-k="obs" placeholder="'+(c.modo==='delivery'?'Ex.: portão preto, ligar ao chegar':'Ex.: vou buscar às 16h')+'">'+esc(c.obs)+'</textarea></div></div>';
  if(c.modo==='retirada') h+='<div class="notice info left">'+ic('store')+'<div><strong>Retirada na loja</strong><br>'+esc(S.loja.endereco)+'</div></div>';
  h+=resumoValores();
  h+='<div class="sticky-cta"><button class="btn btn-primary btn-block btn-lg" data-action="chk-dadosok">Escolher pagamento</button></div>';
  return h;
}
function chkTaxaDe_(nomeBairro){ var b=bairro(nomeBairro); return (b && b.taxa!=null) ? Number(b.taxa)||0 : (Number(S.loja.taxaEntrega)||0); }
function chkTaxa(){ return UI.chk.modo==='delivery' ? chkTaxaDe_(UI.chk.bairro) : 0; }
function resumoValores(){
  var sub=cartSubtotal(), taxa=chkTaxa();
  return '<div class="totbox"><div class="totrow"><span>Subtotal</span><span>'+money(sub)+'</span></div>'+
    (UI.chk.modo==='delivery'?'<div class="totrow"><span>Taxa de entrega</span><span>'+money(taxa)+'</span></div>':'<div class="totrow"><span>Retirada na loja</span><span>sem taxa</span></div>')+
    '<div class="totrow grand"><span>Total</span><strong>'+money(sub+taxa)+'</strong></div></div>';
}

/* pagamento: SÓ na entrega ou na retirada (sem Pix pelo app, sem comprovante) */
var PAG_OPCOES={
  pix:{ic:'pix',t:'Pix na maquininha na hora da entrega',s:function(m){ return m==='delivery'?'Você paga o Pix na maquininha do entregador':'Você paga o Pix na maquininha do balcão'; }},
  cartao:{ic:'card',t:'Cartão na maquininha',s:function(m){ return m==='delivery'?'Crédito ou débito, na entrega':'Crédito ou débito, na retirada'; }},
  dinheiro:{ic:'cash',t:'Dinheiro',s:function(m){ return m==='delivery'?'Na entrega · informe se precisa de troco':'Na retirada'; }}
};
function cliPagamento(){
  var c=UI.chk;
  var h=backCli('dados')+'<div class="pagehead"><h2>Pagamento</h2><p>Você paga '+(c.modo==='delivery'?'na entrega':'na retirada')+'. Nada é cobrado pelo app.</p></div>';
  var opts=[]; if(S.loja.aceitaPix!==false) opts.push('pix'); if(S.loja.aceitaCartao!==false) opts.push('cartao'); if(S.loja.aceitaDinheiro!==false) opts.push('dinheiro');
  h+=opts.map(function(k){ var o=PAG_OPCOES[k]; return '<div class="pay'+(c.pay===k?' sel':'')+'" data-action="chk-pay" data-p="'+k+'"><div class="pic">'+ic(o.ic)+'</div><div><div class="pt">'+o.t+'</div><div class="ps">'+o.s(c.modo)+'</div></div></div>'; }).join('');
  if(c.pay==='dinheiro'){
    h+='<div class="card"><div class="field"><label>Precisa de troco? Para quanto? (opcional)</label><input inputmode="numeric" data-oninput="chk-f" data-k="troco" value="'+esc(c.troco)+'" placeholder="Ex.: 50"></div></div>';
  }
  // CPF na nota: opcional. Quem tem CPF salvo escolhe aqui; quem não tem pode adicionar no perfil.
  if(UI.me.cpf){
    h+='<label class="cpfnota"><input type="checkbox" '+(c.cpfNaNota!==false?'checked':'')+' onchange="H[\'chk-cpfnota\']({},this)"> <span><strong>CPF na nota</strong> · '+esc(UI.me.cpf)+'</span></label>';
  } else {
    h+='<button class="linkbtn" data-action="cli-cpf-add">'+ic('receipt')+' Quer CPF na nota? Adicione no seu perfil (opcional)</button>';
  }
  h+=resumoValores();
  h+='<div class="sticky-cta"><button class="btn btn-primary btn-block btn-lg" data-action="chk-finalizar"'+(c.pay?'':' disabled')+'>Realizar pedido</button></div>';
  return h;
}

/* confirmado + tracker */
function cliConfirmado(){
  var o=order(UI.curOrder); if(!o) return cliHome();
  return '<div class="ok-hero">'+ic('checkc','xl gold')+'<h2>Pedido enviado!</h2>'+
    '<p>Pedido '+esc(o.id)+' · '+esc(statusCliente(o).lbl)+'</p></div>'+
    trackerHTML(o)+resumoPedidoBox(o)+
    '<a class="btn btn-outline btn-block" style="text-decoration:none;margin-top:12px" href="'+waLink(S.loja.whats,'Olá! Fiz o pedido '+o.id+' pelo app.')+'" target="_blank" rel="noopener">'+ic('chat')+' Falar no WhatsApp</a>'+
    '<div class="sp"></div><button class="btn btn-primary btn-block" data-action="cli-go" data-s="pedidos">Ver meus pedidos</button>';
}
function cliTrack(){
  var o=order(UI.curOrder); if(!o) return cliPedidos();
  var h=backCli('pedidos')+'<div class="pagehead"><h2>Pedido '+esc(o.id)+' '+statusBadge(o)+'</h2><p>'+esc(o.dia)+' · '+esc(o.criadoEm)+'</p></div>';
  h+=trackerHTML(o)+resumoPedidoBox(o);
  if(o.status==='aguardando_aceite')
    h+='<div class="sp-sm"></div><button class="btn btn-red btn-block" data-action="cli-cancelar" data-id="'+o.id+'">Cancelar pedido</button>';
  h+='<a class="btn btn-outline btn-block" style="text-decoration:none;margin-top:10px" href="'+waLink(S.loja.whats,'Olá! Sobre o meu pedido '+o.id+'...')+'" target="_blank" rel="noopener">'+ic('chat')+' Falar no WhatsApp</a>';
  return h;
}
function trackerHTML(o){
  var steps=[['Pedido recebido','receipt'],['Aceito e em preparo','clock'],[o.tipo==='delivery'?'Pronto':'Pronto para retirar','check'],[o.tipo==='delivery'?'Saiu para entrega':'Retirado',o.tipo==='delivery'?'delivery':'store']];
  var idx=stepIndex(o);
  if(o.status==='recusado'||o.status==='cancelado')
    return '<div class="card"><div class="notice err">'+ic('x')+'<div>'+(o.status==='recusado'?'Pedido recusado':'Pedido cancelado')+(o.pay&&o.pay.motivoRecusa?' · '+esc(o.pay.motivoRecusa):'')+'</div></div></div>';
  return '<div class="card"><div class="tracker">'+steps.map(function(s,i){
    var cls=i<idx?'done':i===idx?'cur':'future';
    var sub=i===idx?statusCliente(o).sub:'';
    return '<div class="tstep '+cls+'"><div class="tline"></div><div class="tdot">'+(i<idx?ic('check'):ic(s[1]))+'</div>'+
      '<div><div class="tt">'+s[0]+'</div>'+(sub?'<div class="ts">'+esc(sub)+'</div>':'')+'</div></div>';
  }).join('')+'</div></div>';
}
function stepIndex(o){
  switch(o.status){
    case 'aguardando_aceite': return 0;
    case 'em_preparo': return 1;
    case 'pronto': return 2;
    case 'saiu': return 3;
    case 'concluido': return 4;
    default: return 0;
  }
}
function statusCliente(o){
  var m={
    aguardando_aceite:{lbl:'Aguardando a confeitaria',sub:'A confeitaria vai aceitar seu pedido'},
    em_preparo:{lbl:'Em preparo',sub:'Seu pedido está sendo separado'},
    pronto:{lbl:o.tipo==='retirada'?'Pronto para retirada':'Pronto',sub:o.tipo==='retirada'?'Pode vir buscar!':'Aguardando o entregador'},
    saiu:{lbl:'Saiu para entrega',sub:'A caminho do seu endereço'},
    concluido:{lbl:'Concluído',sub:'Pedido finalizado. Bom apetite!'},
    recusado:{lbl:'Pedido recusado',sub:(o.pay&&o.pay.motivoRecusa)||''},
    cancelado:{lbl:'Cancelado',sub:''}
  };
  return m[o.status]||{lbl:o.status,sub:''};
}
function bairroLabel(o){ return o.bairro||''; }
function resumoPedidoBox(o){
  var h='<div class="dp-block"><h4>Itens</h4>'+o.itens.map(function(i){
    var det=itemDet(i);
    return '<div class="dp-item"><span>'+i.qty+'x '+esc(i.nome)+(det?'<div class="dp-obs">'+esc(det)+'</div>':'')+'</span><strong>'+money(i.preco*i.qty)+'</strong></div>';
  }).join('')+'</div>';
  h+='<div class="dp-block"><div class="dp-line"><span>'+(o.tipo==='delivery'?'Entrega':'Retirada')+'</span><strong>'+(o.tipo==='delivery'?esc(o.end)+' · '+esc(bairroLabel(o)):'No local')+'</strong></div>'+
     (o.tipo==='delivery'&&o.ref?'<div class="dp-line"><span>Referência</span><strong>'+esc(o.ref)+'</strong></div>':'')+
     '<div class="dp-line"><span>Pagamento</span><strong>'+esc(o.pay.label)+'</strong></div>'+
     '<div class="dp-line"><span>Subtotal</span><span>'+money(o.subtotal)+'</span></div>'+
     (o.desconto>0?'<div class="dp-line"><span>Desconto'+(o.cupom?' ('+esc(o.cupom)+')':'')+'</span><span>- '+money(o.desconto)+'</span></div>':'')+
     (o.tipo==='delivery'?'<div class="dp-line"><span>Taxa</span><span>'+money(o.taxa)+'</span></div>':'')+
     '<div class="dp-line big"><strong>Total</strong><strong class="gold">'+money(o.total)+'</strong></div>'+
     (o.pay.troco?'<div class="dp-line"><span>Troco para</span><strong>'+money(o.pay.troco)+'</strong></div>':'')+
     (trocoInfo(o).dev>0?'<div class="dp-line"><span>Troco a devolver</span><strong class="gold">'+money(trocoInfo(o).dev)+'</strong></div>':'')+
     '</div>';
  return h;
}

/* meus pedidos */
function cliPedidos(){
  var meDig=telDig(UI.me.tel);
  var meus=meDig ? S.pedidos.filter(function(p){return telDig(p.tel)===meDig;}) : [];
  if(!meus.length) return '<div class="pagehead"><h2>Meus pedidos</h2></div><div class="empty">'+ic('receipt','big')+'Você ainda não fez pedidos.<br><button class="btn btn-outline btn-sm" style="margin-top:14px" data-action="cli-go" data-s="home">Ver cardápio</button></div>';
  var ativos=meus.filter(function(p){return ['concluido','recusado','cancelado'].indexOf(p.status)<0;});
  var hist=meus.filter(function(p){return ['concluido','recusado','cancelado'].indexOf(p.status)>=0;});
  var h='<div class="pagehead"><h2>Meus pedidos</h2></div>';
  if(ativos.length) h+='<div class="catlabel">Em andamento</div>'+ativos.map(ordCardCli).join('');
  if(hist.length) h+='<div class="catlabel">Histórico</div>'+hist.map(ordCardCli).join('');
  return h;
}
function ordCardCli(o){
  var itemsTxt=o.itens.map(function(i){return i.qty+'x '+i.nome;}).join(', ');
  return '<div class="ordcard" data-action="cli-track" data-id="'+o.id+'">'+
    '<div class="oc-top"><span class="oc-id">'+esc(o.id)+'</span>'+statusBadge(o)+'</div>'+
    '<div class="oc-meta">'+esc(o.dia)+' · '+esc(o.criadoEm)+' · '+(o.tipo==='delivery'?'Entrega':'Retirada')+'</div>'+
    '<div class="oc-items">'+esc(itemsTxt)+'</div>'+
    '<div class="oc-foot"><span class="oc-total">'+money(o.total)+'</span>'+
    (o.status==='concluido'?'<button class="btn btn-outline btn-sm" data-action="cli-repetir" data-id="'+o.id+'">Pedir novamente</button>':'<span class="muted">Toque para acompanhar '+ic('chev')+'</span>')+'</div></div>';
}

/* perfil (+ termos e CPF) */
function cliPerfil(){
  var me=UI.me, inicial=(me.nome||'?').trim().charAt(0).toUpperCase();
  var voltar=UI.cli.voltar==='pagamento' && UI.cart.length;
  var h=(voltar?backCli('pagamento'):'')+'<div class="pagehead"><h2>'+(voltar?'Concluir cadastro':'Meu perfil')+'</h2>'+(voltar?'<p>Falta pouco para fechar seu pedido.</p>':'')+'</div>';
  if(CLOUD && !me.termos){
    h+='<div class="card termos-card"><div class="tc-t">'+ic('lock')+' Termos de Uso e Privacidade</div>'+
       '<p>Para fazer pedidos, leia e aceite os Termos de Uso e a Política de Privacidade da Gordinha Confeitaria. Eles explicam quais dados usamos (nome, WhatsApp, endereço e, se você quiser, CPF para a nota fiscal) e por quê.</p>'+
       '<a class="linkbtn" href="termos.html" target="_blank" rel="noopener">'+ic('receipt')+' Ler os termos completos</a>'+
       '<button class="btn btn-primary btn-block" data-action="termos-aceitar">'+ic('check')+' Li e aceito</button></div>';
  }
  if(UI.cli.primeiroCadastro && !voltar){
    h+='<div class="notice ok left">'+ic('checkc')+'<div><strong>Quase pronto!</strong> Se quiser, já deixe seu endereço e o CPF para a nota (opcional). Ou pule e vá direto ao cardápio.'+
       '<div style="margin-top:8px"><button class="btn btn-outline btn-sm" data-action="pular-cadastro">Pular por enquanto</button></div></div></div>';
  }
  h+='<div class="perfil-top"><div class="avatar-lg">'+esc(inicial)+'</div>'+
     '<div><div class="pf-nome">'+esc(me.nome||'Visitante')+'</div><div class="pf-tel">'+esc(me.tel?fmtTel(me.tel):'Sem telefone')+'</div></div></div>';
  h+='<div class="card"><div class="field"><label>Nome</label><input data-oninput="me-f" data-k="nome" value="'+esc(me.nome||'')+'"></div>'+
     '<div class="field"><label>WhatsApp</label><input inputmode="tel" data-oninput="me-f" data-k="tel" value="'+esc(me.tel||'')+'"></div>'+
     '<button class="btn btn-outline btn-sm btn-block" data-action="me-salvar">Salvar dados</button></div>';
  // CPF: opcional, só para a nota fiscal. O app nunca guarda o CPF inteiro: o servidor devolve mascarado.
  h+='<div class="catlabel">CPF na nota (opcional)</div><div class="card">';
  if(me.cpf){
    h+='<div class="cpf-row"><div><strong>'+esc(me.cpf)+'</strong><div class="muted small2">Guardado com criptografia. Usado só na nota fiscal.</div></div>'+
       '<button class="btn btn-ghost btn-sm" data-action="me-cpf-rm">Remover</button></div>';
  } else {
    h+='<div class="field"><label>CPF</label><input id="me-cpf" inputmode="numeric" maxlength="14" placeholder="000.000.000-00" oninput="this.value=mascaraCpf_(this.value)"'+(me.termos||!CLOUD?'':' disabled')+'></div>'+
       (me.termos||!CLOUD?'':'<div class="muted small2" style="margin-bottom:8px">Aceite os termos acima para adicionar o CPF.</div>')+
       '<button class="btn btn-outline btn-sm btn-block" data-action="me-cpf-salvar"'+(me.termos||!CLOUD?'':' disabled')+'>Salvar CPF</button>';
  }
  h+='</div>';
  h+='<div class="catlabel">Endereços salvos</div>';
  if((me.enderecos||[]).length){
    h+=me.enderecos.map(function(e,i){
      return '<div class="addr"><span class="ad-ic">'+ic('pin')+'</span><div class="ad-b"><div class="ad-t">'+esc((e.rua||'')+(e.numero?', '+e.numero:''))+'</div><div class="ad-s">'+esc(e.bairro||'')+(e.comp?' · '+esc(e.comp):'')+'</div></div>'+
        (i===0?'<span class="ad-def">Padrão</span>':'')+'<button class="ci-trash" data-action="me-endrm" data-i="'+i+'" aria-label="Remover endereço">'+ic('trash')+'</button></div>';
    }).join('');
  } else h+='<div class="empty" style="padding:24px">Nenhum endereço salvo ainda.</div>';
  h+='<button class="btn btn-ghost btn-block" style="margin-top:8px" data-action="me-endadd">'+ic('plus')+' Adicionar endereço</button>';
  if(voltar) h+='<div class="sticky-cta"><button class="btn btn-primary btn-block btn-lg" data-action="voltar-pedido">'+ic('back')+' Salvar e voltar ao pedido</button></div>';
  else h+='<div class="sp"></div><a class="linkbtn" href="termos.html" target="_blank" rel="noopener">'+ic('lock')+' Termos de Uso e Política de Privacidade</a>'+
          '<div class="sp"></div><button class="btn btn-red btn-block" data-action="cli-logout">'+ic('x')+' Sair da conta</button>';
  return h;
}
function mascaraCpf_(v){ var d=String(v||'').replace(/\D/g,'').slice(0,11); return d.replace(/^(\d{3})(\d)/,'$1.$2').replace(/^(\d{3})\.(\d{3})(\d)/,'$1.$2.$3').replace(/\.(\d{3})(\d)/,'.$1-$2'); }
function cpfValido_(c){ c=String(c||'').replace(/\D/g,''); if(c.length!==11||/^(\d)\1{10}$/.test(c)) return false;
  for(var t=9;t<11;t++){ var s=0; for(var i=0;i<t;i++) s+=Number(c[i])*(t+1-i); if(((s*10)%11)%10!==Number(c[t])) return false; } return true; }
function backCli(to){ return '<div class="backbar"><button class="backbtn" data-action="cli-go" data-s="'+to+'">'+ic('back')+' Voltar</button></div>'; }

/* status badge */
function statusBadge(o){
  var map={ aguardando_comprovante:['valid','attach','Aguard. comprovante'], em_validacao:['valid','clock','Em validação'],
    aguardando_aceite:['aceite','bell','Aguard. aceite'], em_preparo:['preparo','clock','Em preparo'],
    pronto:['pronto','check','Pronto'], saiu:['entrega','delivery','Saiu p/ entrega'],
    concluido:['ok','checkc','Concluído'], recusado:['recusado','x','Recusado'], cancelado:['cancel','x','Cancelado'] };
  var m=map[o.status]||['novo','dot',o.status];
  return '<span class="st '+m[0]+'">'+ic(m[1])+m[2]+'</span>';
}

/* ============================================================================
   APP DO DONO (ADMIN)
   ============================================================================ */
var ADM_MODS=[
  ['promocoes','percent','Promoções e ofertas','Combos, cupons e destaques'],
  ['entregas','delivery','Entregas','Bairros, taxas, horário e pausa das entregas'],
  ['horarios','clock','Horários','Abrir, fechar ou pausar a loja'],
  ['pagamentos','cash','Pagamentos','Formas aceitas na entrega/retirada'],
  ['impressao','printer','Impressão','Impressora do balcão (cabo)'],
  ['relatorios','chart','Relatórios','Vendas, produtos e dias'],
  ['clientes','users','Clientes','Base e histórico'],
  ['equipe','lock','Equipe','Logins e permissões'],
  ['marca','paint','Marca','Logo, banner e aparência']
];
var ATENDENTE_MODS=['impressao'];   // a atendente também pode pausar as entregas pela aba Entregas? não: só o dono
function modAllowed(m){ return isAdmin() || ATENDENTE_MODS.indexOf(m)>=0; }

/* Alerta flutuante fixo: pedidos esperando ação (validação/aceite). Some quando não há pendências. */
function admAlerta(){
  if(!UI.adm.logged) return '';
  var pend=S.pedidos.filter(function(p){return p.status==='aguardando_aceite';}).length;
  if(!pend) return '';
  // não mostra quando já está na própria lista de pedidos
  if(!UI.adm.order && !UI.adm.mais && UI.adm.tab==='pedidos') return '';
  return '<button class="adm-alert" data-action="adm-kpi" data-f="todos"><span class="aa-ic">'+ic('bell')+'</span>'+
    '<span class="aa-tx"><strong>'+pend+' pedido(s) esperando ação</strong><span>Toque para ver e agilizar</span></span>'+
    '<span class="aa-cta">Ver pedidos</span></button>';
}

function viewAdmin(){
  if(!UI.adm.logged) return admLogin();
  var content;
  if(UI.adm.order) content=admDetalhe(order(UI.adm.order));
  else if(UI.adm.mais) content=modAllowed(UI.adm.mais)?admMaisModulo(UI.adm.mais):admSemPermissao();
  else if(UI.adm.tab==='visao') content=admVisao();
  else if(UI.adm.tab==='pedidos') content=admPedidos();
  else if(UI.adm.tab==='cardapio') content=admCardapio();
  else if(UI.adm.tab==='mais') content=admMais();
  else content=admVisao();
  return '<div class="stage wide">'+admTop()+admSidebar()+'<div class="adm-scroll">'+avisoPausa_()+avisoEntregasPausadas_()+avisoImpressora_()+content+'</div>'+admAlerta()+admTabs()+'</div>';
}
function admSemPermissao(){ return '<div class="empty">'+ic('lock','big')+'Este módulo é exclusivo do dono.</div>'; }
function admLogin(){
  return loginMoldura_('adm','<h1><span class="so-pc">Gordinha · Painel</span><span class="so-cel">Gordinha Confeitaria</span></h1><p>Gestão da sua confeitaria<br>em um só lugar.</p>',
    '<div class="lg2-head tile"><div class="lg2-tile" aria-hidden="true">'+ic('crown')+'</div><div class="lg2-ht"><h2><span class="so-pc">Gordinha Confeitaria</span><span class="so-cel">Acesse sua conta</span></h2><p class="lg2-sub">Acesso exclusivo do dono e da equipe.</p></div></div>'+
    '<div class="field"><label for="lg-user">'+ic('user')+' Usuário</label><input id="lg-user" placeholder="Digite seu usuário" autocomplete="username" autocapitalize="none" enterkeyhint="next"></div>'+
    '<div class="field"><label for="lg-pass">'+ic('lock')+' Senha</label><div class="lg2-pass"><input id="lg-pass" type="password" placeholder="Digite sua senha" autocomplete="current-password" enterkeyhint="go">'+
      '<button type="button" class="lg2-eye" data-action="lg-eye" aria-label="Mostrar senha">'+ic('eyeoff')+'</button></div></div>'+
    '<button class="btn btn-primary btn-block btn-lg" data-action="adm-login">Entrar '+ic('arrow')+'</button>');
}
// Tela de login no visual das referências do Eduardo (19/12/2026): fundo creme-rosado, calda rosa escorrendo no topo,
// formas verde-claras nos cantos, logo em selo redondo, cartão branco, campos rosa e botão verde. Mesmos campos e ações.
function loginMoldura_(cls,marca,cartao){
  var deco='<div class="lg2-calda" aria-hidden="true"></div><div class="lg2-blob g1" aria-hidden="true"></div><div class="lg2-blob g2" aria-hidden="true"></div>'+
    '<div class="lg2-blob p1" aria-hidden="true"></div><div class="lg2-coracao" aria-hidden="true"></div>';
  return '<div class="lg2 '+cls+'">'+deco+
    '<div class="lg2-brand"><div class="lg2-selo"><img src="assets/logo-gordinha.jpg" alt="Gordinha Confeitaria"></div>'+marca+
    '<div class="lg2-div" aria-hidden="true"><span></span>'+ic('heart')+'<span></span></div></div>'+
    '<div class="lg2-card"><span class="lg2-brilho" aria-hidden="true"></span>'+cartao+'</div>'+
    '<img class="lg2-doces" src="assets/login-doces.jpg" alt="" aria-hidden="true"></div>';
}
on('lg-eye',function(d,t){ var i=$('lg-pass'); if(!i) return; var ver=i.type==='password'; i.type=ver?'text':'password'; t.innerHTML=ic(ver?'eye':'eyeoff'); t.setAttribute('aria-label',ver?'Esconder senha':'Mostrar senha'); i.focus(); });
function avisoPausa_(){
  if(!pausaVale(S.loja)) return '';
  return '<div class="notice pausa">'+ic('clock')+'<div><strong>LOJA PAUSADA até '+horaPausa(S.loja)+'.</strong> Os clientes não conseguem finalizar pedido.'+
    (isAdmin()?' <button class="btn-reabrir" data-action="adm-toggle-pausa">Reabrir agora</button>':'')+'</div></div>';
}
function avisoEntregasPausadas_(){
  if(!(S.loja&&S.loja.entregaPausada) || pausaVale(S.loja)) return '';
  return '<div class="notice warn">'+ic('delivery')+'<div><strong>ENTREGAS PAUSADAS.</strong> Os clientes só conseguem pedir para retirar.'+
    (isAdmin()?' <button class="btn-reabrir" data-action="adm-toggle-entregas">Reabrir entregas</button>':'')+'</div></div>';
}
function admTop(){
  var pend=S.pedidos.filter(function(p){return p.status==='aguardando_aceite';}).length;
  return '<div class="topbar"><img class="logo" src="assets/logo-gordinha.jpg" alt="">'+
    '<div class="tb-id"><div class="tb-tt">Gordinha Confeitaria</div><div class="tb-sub">'+esc(UI.adm.user.nome)+' · '+(isAdmin()?'Dono':'Atendente')+(estacaoImpressao_()?' · '+ic('printer')+' impressora do balcão':'')+'</div></div>'+
    '<div class="tb-right"><button class="iconbtn" data-action="adm-tab" data-t="pedidos" aria-label="Pedidos pendentes">'+ic('bell')+(pend?'<span class="badge">'+pend+'</span>':'')+'</button>'+
    '<button class="iconbtn" data-action="adm-logout" aria-label="Sair" title="Sair">'+ic('logout')+'</button></div></div>';
}
function admSidebar(){
  var items=[['visao','chart','Visão geral'],['pedidos','receipt','Pedidos'],['cardapio','cardapio','Cardápio'],['mais','gear','Mais']];
  return '<div class="sidebar">'+items.map(function(it){
    var on=(!UI.adm.order&&!UI.adm.mais&&UI.adm.tab===it[0]);
    return '<button class="sidebtn'+(on?' on':'')+'" data-action="adm-tab" data-t="'+it[0]+'"><span class="si">'+ic(it[1])+'</span>'+it[2]+'</button>';
  }).join('')+'</div>';
}
function admTabs(){
  var pend=S.pedidos.filter(function(p){return p.status==='aguardando_aceite';}).length;
  function t(k,icn,lb){ var on=(!UI.adm.order&&!UI.adm.mais&&UI.adm.tab===k);
    var b=(k==='pedidos'&&pend)?'<span class="tbadge">'+pend+'</span>':'';
    return '<button class="tab'+(on?' on':'')+'" data-action="adm-tab" data-t="'+k+'" aria-label="'+lb+'"><span class="ti">'+ic(icn)+'</span>'+lb+b+'</button>'; }
  return '<div class="tabbar">'+t('visao','chart','Visão')+t('pedidos','receipt','Pedidos')+t('cardapio','cardapio','Cardápio')+t('mais','gear','Mais')+'</div>';
}

/* Visão geral */
function admVisao(){
  var P=S.pedidos;
  function c(fn){ return P.filter(function(p){return p.dia===hoje()&&fn(p);}).length; }   // KPIs do topo = só de hoje (não mistura dia anterior)
  var novos=c(function(p){return p.status==='aguardando_aceite';});
  var preparo=c(function(p){return p.status==='em_preparo';});
  var prontos=c(function(p){return p.status==='pronto';});
  var entrega=c(function(p){return p.status==='saiu';});
  var h='<div class="pagehead"><h2>Visão geral</h2><p>Resumo da operação · '+hoje()+'</p></div>';
  h+='<div class="kpi-grid">'+
    kpi('aguardando_aceite',novos,'Novos pedidos','bell',novos>0)+
    kpi('em_preparo',preparo,'Em preparo','clock')+
    kpi('pronto',prontos,'Prontos','check')+
    kpi('saiu',entrega,'Em entrega','delivery')+'</div>';
  if(isAdmin()){
    var conclHoje=P.filter(function(p){return p.status==='concluido'&&p.dia===hoje();}).length;
    var fatHoje=P.filter(function(p){return p.status==='concluido'&&p.dia===hoje();}).reduce(function(a,p){return a+p.total;},0);
    var novosCli=S.clientes.filter(function(cl){ return cl.criadoEm && new Date(cl.criadoEm).toLocaleDateString('pt-BR')===hoje(); }).length;
    h+='<div class="adm-sec-t">Hoje</div><div class="kpi-grid">'+
      kpiPlain(money(fatHoje),'Faturamento','tag',true)+kpiPlain(conclHoje,'Concluídos','checkc')+
      kpiPlain(S.clientes.length,'Clientes na base','users')+kpiPlain('+'+novosCli,'Novos hoje','star')+'</div>';
    var cx=caixaDoDia(hoje());
    function cxr(lb,v,n){ return '<div class="dp-line"><span>'+lb+' <span class="muted">('+n+')</span></span><strong>'+money(v)+'</strong></div>'; }
    h+='<div class="adm-sec-t">Caixa de hoje</div><div class="card">'+
      cxr('Dinheiro',cx.val.dinheiro,cx.qtd.dinheiro)+
      cxr('Pix na maquininha',cx.val.pix,cx.qtd.pix)+
      cxr('Cartão Débito',cx.val.debito,cx.qtd.debito)+
      cxr('Cartão Crédito',cx.val.credito,cx.qtd.credito)+
      (cx.qtd.cartao?cxr('Cartão (sem tipo)',cx.val.cartao,cx.qtd.cartao):'')+
      '<div class="dp-line" style="border-top:1px solid var(--line);margin-top:4px;padding-top:8px"><span>Entregas / Retiradas</span><strong>'+cx.entN+' / '+cx.retN+'</strong></div>'+
      '<div class="dp-line big"><strong>Total do dia</strong><strong class="gold">'+money(cx.tot)+'</strong></div>'+
      '<button class="btn btn-primary btn-block" style="margin-top:10px" data-action="adm-fechamento">'+ic('printer')+' Fechar caixa do dia</button>'+
      '</div>';
  }
  var esgotados=S.produtos.filter(function(p){return p.disp==='esgotado';}).length;
  if(esgotados) h+='<div class="notice info" style="margin-top:16px">'+ic('info')+'<div>'+esgotados+' produto(s) marcados como esgotados hoje. Eles ficam <strong>escondidos do app do cliente</strong> até você reativar.</div></div>';
  return h;
}
function kpi(filter,n,label,icn,hl){ return '<button class="kpi'+(hl?' hl':'')+'" data-action="adm-kpi" data-f="'+filter+'"><span class="k-ic">'+ic(icn)+'</span><div class="k-n">'+n+'</div><div class="k-l">'+label+'</div></button>'; }
function kpiPlain(n,label,icn,hl){ return '<div class="kpi'+(hl?' hl':'')+'"><span class="k-ic">'+ic(icn)+'</span><div class="k-n">'+n+'</div><div class="k-l">'+label+'</div></div>'; }

/* Pedidos */
var FILTERS=[['todos','Todos'],['aguardando_aceite','Novos'],['em_preparo','Preparo'],['pronto','Prontos'],['saiu','Entrega'],['concluido','Concluídos'],['recusado','Recusados']];
function admPedidos(){
  var f=UI.adm.filter||'todos', ft=UI.adm.filterTipo||'todos', fp=UI.adm.filterPay||'todos', fd=UI.adm.filterDia||'hoje';
  function diaOk(p){ return fd==='hoje'?p.dia===hoje():(fd==='anteriores'?p.dia!==hoje():true); }
  var base=S.pedidos.filter(diaOk);
  var list=base.filter(function(p){
    if(f!=='todos'&&p.status!==f) return false;
    if(ft!=='todos'&&p.tipo!==ft) return false;
    if(fp!=='todos'&&p.pay.metodo!==fp) return false;
    return true;
  });
  var h='<div class="pagehead"><h2>Pedidos</h2><p>'+list.length+' pedido(s)'+(fd==='hoje'?' · hoje':(fd==='anteriores'?' · dias anteriores':' · todos os dias'))+'</p></div>';
  h+='<div class="filters">'+[['hoje','Hoje'],['anteriores','Anteriores'],['todos','Todos os dias']].map(function(x){
    var n=S.pedidos.filter(function(p){ return x[0]==='hoje'?p.dia===hoje():(x[0]==='anteriores'?p.dia!==hoje():true); }).length;
    return '<button class="chip'+(fd===x[0]?' on':'')+'" data-action="adm-filter-dia" data-f="'+x[0]+'">'+x[1]+' ('+n+')</button>';
  }).join('')+'</div>';
  h+='<div class="filters">'+FILTERS.map(function(x){
    var n=x[0]==='todos'?base.length:base.filter(function(p){return p.status===x[0];}).length;
    return '<button class="chip'+(f===x[0]?' on':'')+'" data-action="adm-filter" data-f="'+x[0]+'">'+x[1]+' ('+n+')</button>';
  }).join('')+'</div>';
  h+='<div class="filters">'+
    [['todos','Tipo: todos'],['delivery','Entrega'],['retirada','Retirada']].map(function(x){return '<button class="chip'+(ft===x[0]?' on':'')+'" data-action="adm-filter-tipo" data-f="'+x[0]+'">'+x[1]+'</button>';}).join('')+
    [['todos','Pgto: todos'],['pix','Pix'],['dinheiro','Dinheiro'],['cartao','Cartão']].map(function(x){return '<button class="chip'+(fp===x[0]?' on':'')+'" data-action="adm-filter-pay" data-f="'+x[0]+'">'+x[1]+'</button>';}).join('')+'</div>';
  if(!list.length) h+='<div class="empty">'+ic('receipt','big')+(fd==='hoje'?'Nenhum pedido hoje ainda.':'Nenhum pedido neste filtro.')+'</div>';
  else h+='<div class="ord-grid">'+list.map(admOrderItem).join('')+'</div>';
  return h;
}
function admOrderItem(o){
  var acao=proximaAcaoLabel(o);
  return '<button class="oitem" data-action="adm-open" data-id="'+o.id+'">'+
    '<div class="oi-top"><span class="oi-id">'+esc(o.id)+'</span>'+statusBadge(o)+'</div>'+
    '<div class="oi-cli">'+esc(o.nome)+' · '+esc(fmtTel(o.tel))+'</div>'+
    '<div class="oi-tags"><span class="tag">'+(o.tipo==='delivery'?'Entrega':'Retirada')+'</span>'+(temPromo_(o)?'<span class="tag tag-promo">'+ic('percent')+' Promoção</span>':'')+'<span class="tag">'+esc(o.pay.label)+'</span><span class="tag">'+esc(o.criadoEm)+'</span></div>'+
    '<div class="oi-mid"><span class="oi-total">'+money(o.total)+'</span>'+(acao?'<span class="oi-acao">'+esc(acao)+' '+ic('chev')+'</span>':'<span class="muted">ver detalhes '+ic('chev')+'</span>')+'</div></button>';
}
function proximaAcaoLabel(o){
  switch(o.status){
    case 'aguardando_aceite': return 'Aceitar';
    case 'em_preparo': return 'Marcar pronto';
    case 'pronto': return o.tipo==='delivery'?'Saiu p/ entrega':'Confirmar retirada';
    case 'saiu': return 'Concluir';
    default: return '';
  }
}

/* Mensagens rápidas do dono para o cliente (via WhatsApp, com o número cadastrado) */
function admMensagens(o){
  if(!telValido(o.tel)) return '<div class="dp-block"><h4>Mensagem ao cliente</h4><div class="notice warn">'+ic('warn')+'<div>Este cliente não tem um número válido cadastrado, então não dá pra enviar mensagem. Peça o WhatsApp e cadastre no pedido.</div></div></div>';
  var nome=(o.nome||'').split(' ')[0], loja=S.loja.nome;
  var msgs=[
    ['A caminho','Olá '+nome+'! Seu pedido '+o.id+' da '+loja+' já saiu e está a caminho.'],
    ['Vai atrasar','Olá '+nome+', aqui é da '+loja+'. Seu pedido '+o.id+' vai atrasar um pouquinho. Obrigado pela paciência!'],
    ['Achar endereço','Olá '+nome+', o entregador está com dificuldade para achar seu endereço. Pode mandar um ponto de referência ou a localização?'],
    ['Pronto p/ retirada','Olá '+nome+'! Seu pedido '+o.id+' já está pronto para retirada na '+loja+'.']
  ];
  return '<div class="dp-block"><h4>Mensagem ao cliente</h4><div class="msg-grid">'+
    msgs.map(function(m){ return '<a class="btn btn-outline btn-sm" href="'+waLink(o.tel,m[1])+'" target="_blank" rel="noopener">'+ic('chat')+' '+m[0]+'</a>'; }).join('')+'</div>'+
    '<a class="btn btn-ghost btn-sm btn-block" style="margin-top:8px" href="'+waLink(o.tel,'')+'" target="_blank" rel="noopener">'+ic('edit')+' Escrever mensagem livre</a></div>';
}
/* Detalhe do pedido */
function admDetalhe(o){
  if(!o) return admPedidos();
  var h='<div class="backbar"><button class="backbtn" data-action="adm-back">'+ic('back')+' Voltar aos pedidos</button></div>';
  h+='<div class="pagehead"><h2>Pedido '+esc(o.id)+' '+statusBadge(o)+'</h2><p>'+esc(o.dia)+' · '+esc(o.criadoEm)+(temPromo_(o)?' <span class="tag tag-promo">'+ic('percent')+' Promoção</span>':'')+'</p></div>';
  if(isAdmin()) h+='<div style="text-align:right;margin:-6px 0 10px"><button class="btn btn-primary btn-sm" data-action="adm-editar" data-id="'+esc(o.id)+'">'+ic('edit')+' Editar pedido</button></div>';
  h+='<div class="det-cols">';
  h+='<div class="det-col"><div class="dp-block"><h4>Cliente</h4>'+
     '<div class="dp-line"><span>Nome</span><strong>'+esc(o.nome)+'</strong></div>'+
     '<div class="dp-line"><span>WhatsApp</span><strong>'+esc(fmtTel(o.tel))+'</strong></div>'+
     (o.tipo==='delivery'?'<div class="dp-line"><span>Endereço</span><strong>'+esc(o.end)+'</strong></div>'+
        '<div class="dp-line"><span>Bairro</span><strong>'+esc(bairroLabel(o))+'</strong></div>'+(o.comp?'<div class="dp-line"><span>Complemento</span><strong>'+esc(o.comp)+'</strong></div>':'')+(o.ref?'<div class="dp-line"><span>Referência</span><strong>'+esc(o.ref)+'</strong></div>':''):'<div class="dp-line"><span>Tipo</span><strong>Retirada no local</strong></div>')+
     '</div>'+admMensagens(o);
  h+='<div class="dp-block"><h4>Itens</h4>'+o.itens.map(function(i){
    var det=itemDet(i);
    return '<div class="dp-item"><span>'+i.qty+'x '+esc(i.nome)+(det?'<div class="dp-obs">'+esc(det)+'</div>':'')+'</span><strong>'+money(i.preco*i.qty)+'</strong></div>';
  }).join('')+(o.obs?'<div class="notice info">'+ic('edit')+'<div>'+esc(o.obs)+'</div></div>':'')+'</div></div>';
  h+='<div class="det-col"><div class="dp-block"><h4>Pagamento</h4>'+
     '<div class="dp-line"><span>Forma</span><strong>'+esc(o.pay.label)+'</strong></div>'+
     '<div class="dp-line"><span>Situação</span><strong>'+payStatusLabel(o)+'</strong></div>'+
     (o.cpfNaNota?'<div class="dp-line"><span>CPF na nota</span><strong>'+(UI.adm._cpf&&UI.adm._cpf.id===o.id?esc(UI.adm._cpf.cpf):esc(o.cpfMascara||'sim'))+'</strong></div>'+
       (UI.adm._cpf&&UI.adm._cpf.id===o.id?'':'<button class="btn btn-outline btn-sm btn-block" style="margin:6px 0" data-action="adm-ver-cpf" data-id="'+esc(o.id)+'">'+ic('lock')+' Ver CPF para a nota</button>'):'')+
     (o.pay.troco?'<div class="dp-line"><span>Troco para</span><strong>'+money(o.pay.troco)+'</strong></div>':'')+
     (trocoInfo(o).dev>0?'<div class="dp-line"><span>Troco a devolver</span><strong class="gold">'+money(trocoInfo(o).dev)+'</strong></div>':'')+
     '<div class="dp-line"><span>Subtotal</span><span>'+money(o.subtotal)+'</span></div>'+
     (o.desconto>0?'<div class="dp-line"><span>Desconto'+(o.cupom?' ('+esc(o.cupom)+')':'')+'</span><span>- '+money(o.desconto)+'</span></div>':'')+
     (o.tipo==='delivery'?'<div class="dp-line"><span>Taxa de entrega</span><span>'+money(o.taxa)+'</span></div>':'')+
     '<div class="dp-line big"><strong>Total</strong><strong class="gold">'+money(o.total)+'</strong></div>'+
     (o.valorEnviadoPeloCelular!=null?'<div class="notice warn" style="margin-top:8px">'+ic('warn')+'<div>O app do cliente mandou '+money(o.valorEnviadoPeloCelular)+'. Vale o valor do servidor: <strong>'+money(o.total)+'</strong>.</div></div>':'')+'</div>';
  h+='<div class="actionbar">'+admAcoes(o)+'</div>';
  h+='<div class="dp-block"><h4>Histórico</h4>'+(o.historico||[]).map(function(x){
    return '<div class="dp-line"><span>'+esc(x.t)+' · '+esc(x.who)+'</span><span>'+esc(x.act)+'</span></div>';
  }).join('')+'</div></div>';
  h+='</div>';
  return h;
}
function payStatusLabel(o){
  if(o.status==='concluido') return 'Recebido';
  return o.tipo==='delivery'?'Receber na entrega (maquininha/dinheiro)':'Receber na retirada';
}
function admAcoes(o){
  switch(o.status){
    case 'aguardando_aceite':
      return '<button class="btn btn-primary btn-block btn-lg" data-action="adm-aceitar" data-id="'+o.id+'">'+ic('printer')+' Aceitar e imprimir cupom</button>'+
             '<button class="btn btn-red btn-block" data-action="adm-recusar" data-id="'+o.id+'">Recusar pedido</button>';
    case 'em_preparo':
      return (o.impresso||!estacaoImpressao_()?'':'<div class="notice warn">'+ic('printer')+'<div>Cupom ainda não impresso.</div></div>')+
             '<button class="btn btn-green btn-block btn-lg" data-action="adm-pronto" data-id="'+o.id+'">'+ic('check')+' Marcar como pronto</button>'+
             '<button class="btn btn-outline btn-block" data-action="adm-reimprimir" data-id="'+o.id+'">'+ic('printer')+' Reimprimir cupom</button>'+
             (isAdmin()?'<button class="btn btn-red btn-block" data-action="adm-cancelar-admin" data-id="'+o.id+'">Cancelar pedido (dono)</button>':'');
    case 'pronto':
      return (o.tipo==='delivery'
        ? '<button class="btn btn-primary btn-block btn-lg" data-action="adm-saiu" data-id="'+o.id+'">'+ic('delivery')+' Saiu para entrega</button>'
        : '<button class="btn btn-green btn-block btn-lg" data-action="adm-concluir" data-id="'+o.id+'">'+ic('check')+' Confirmar retirada e pagamento</button>')+
        (isAdmin()?'<button class="btn btn-red btn-block" data-action="adm-cancelar-admin" data-id="'+o.id+'">Cancelar pedido (dono)</button>':'');
    case 'saiu':
      return '<button class="btn btn-green btn-block btn-lg" data-action="adm-concluir" data-id="'+o.id+'">'+ic('check')+' Concluir entrega</button>';
    case 'concluido': return '<div class="notice ok">'+ic('checkc')+'<div>Pedido concluído.</div></div>';
    case 'recusado': return '<div class="notice err">'+ic('x')+'<div>Pedido recusado'+(o.pay.motivoRecusa?': '+esc(o.pay.motivoRecusa):'')+'</div></div>';
    case 'cancelado': return '<div class="notice">'+ic('x')+'<div>Pedido cancelado'+(o.pay.motivoRecusa?': '+esc(o.pay.motivoRecusa):'')+'</div></div>';
    default: return '';
  }
}

/* ============================================================================
   IMPRESSÃO NO BALCÃO (cabo USB) · Bematech MP-4200 TH, bobina 80 mm
   O computador do balcão abre o painel pelo atalho do Chrome com --kiosk-printing: o window.print()
   manda direto para a impressora padrão do Windows, sem abrir a janela de impressão.
   Só o aparelho marcado como "Este aparelho imprime" imprime sozinho. Se o pedido for aceito pelo celular,
   o computador do balcão vê o pedido aceito e ainda não impresso, imprime e marca como impresso.
   ============================================================================ */
var ESTACAOKEY='gordinha_estacao_impressao';
function estacaoImpressao_(){ try{ return localStorage.getItem(ESTACAOKEY)==='1'; }catch(e){ return false; } }
function avisoImpressora_(){
  if(!UI.adm.logged || estacaoImpressao_() || UI.adm.mais==='impressao') return '';
  if(window.matchMedia && window.matchMedia('(max-width: 900px)').matches) return '';   // celular: o cupom sai no computador
  return '<div class="notice info">'+ic('printer')+'<div>Este é o computador do balcão? <button class="btn-reabrir" data-action="adm-mais" data-m="impressao">Ligar a impressão automática</button></div></div>';
}
function temPromo_(o){ return (o.itens||[]).some(function(i){ return !!i.promoId; }); }
function itensCupom_(i){
  var det=[]; if(i.itensPromo&&i.itensPromo.length) det.push(i.itensPromo.join(' + ')); if(i.varNome) det.push(i.varNome); if(i.sabor) det.push('Sabor: '+i.sabor);
  (i.adics||[]).forEach(function(a){ det.push((a.qty>1?a.qty+'x ':'+ ')+a.nome); });
  return det;
}
function cupomHTML(o,reimp){
  var itens=(o.itens||[]).map(function(i){
    var det=itensCupom_(i);
    return '<div class="tk-l tk-item"><span>'+i.qty+'x '+(i.promoId?'PROMO: ':'')+esc(i.nome)+'</span><span>'+money(i.preco*i.qty)+'</span></div>'+
      (det.length?'<div class="tk-obs">'+esc(det.join(' · '))+'</div>':'')+
      (i.obs?'<div class="tk-obs"><strong>OBS:</strong> '+esc(i.obs)+'</div>':'');
  }).join('');
  return '<div class="ticket"><h1>GORDINHA CONFEITARIA</h1><div class="tk-c">Pedido pelo app</div>'+
    (reimp?'<div class="reimp">*** REIMPRESSÃO ***</div>':'')+
    '<div class="tk-big">'+esc(o.id)+'</div>'+
    '<div class="tk-tipo">'+(o.tipo==='delivery'?'ENTREGA':'RETIRADA NA LOJA')+(temPromo_(o)?' · PROMOÇÃO':'')+'</div><hr>'+
    '<div class="tk-l"><span>'+esc(o.dia)+'</span><span>'+esc(o.criadoEm)+'</span></div>'+
    '<div class="tk-l"><span>Cliente</span><span>'+esc(o.nome)+'</span></div>'+
    '<div class="tk-l"><span>WhatsApp</span><span>'+esc(fmtTel(o.tel))+'</span></div>'+
    (o.tipo==='delivery'?'<div class="tk-end"><strong>'+esc(o.end)+'</strong> · '+esc(bairroLabel(o))+(o.comp?'<br>'+esc(o.comp):'')+(o.ref?'<br>Ref.: '+esc(o.ref):'')+'</div>':'')+
    '<hr>'+itens+'<hr>'+
    '<div class="tk-l"><span>Subtotal</span><span>'+money(o.subtotal)+'</span></div>'+
    (o.tipo==='delivery'?'<div class="tk-l"><span>Entrega</span><span>'+money(o.taxa)+'</span></div>':'')+
    '<div class="tk-l tk-tot"><strong>TOTAL</strong><strong>'+money(o.total)+'</strong></div>'+
    '<div class="tk-l"><span>Pagamento</span><strong>'+esc(o.pay.label)+'</strong></div>'+
    (o.pay.troco?'<div class="tk-l"><span>Troco para</span><span>'+money(o.pay.troco)+'</span></div>':'')+
    (trocoInfo(o).dev>0?'<div class="tk-l"><strong>LEVAR DE TROCO</strong><strong>'+money(trocoInfo(o).dev)+'</strong></div>':'')+
    (o.cpfNaNota?'<div class="tk-l"><span>CPF na nota</span><strong>SIM</strong></div>':'')+
    (o.obs?'<hr><div class="tk-obsg"><strong>Obs.:</strong> '+esc(o.obs)+'</div>':'')+
    '<hr><div class="tk-c">Cobrar '+(o.tipo==='delivery'?'na entrega':'na retirada')+'</div></div>';
}
var _imprimindo=false;
function imprimirHTML_(html){
  var pa=$('print-area'); if(!pa) return;
  pa.innerHTML=html;
  _imprimindo=true;
  setTimeout(function(){ try{ window.print(); }catch(e){} _imprimindo=false; },60);
}
function imprimirCupom(o,reimp){
  imprimirHTML_(cupomHTML(o,reimp));
  if(estacaoImpressao_()) toast('Cupom '+o.id+' enviado para a impressora','ok');
}
// computador do balcão: imprime sozinho os pedidos aceitos (por qualquer aparelho) que ainda não foram impressos
var _jaImpressos={};
function autoImprimir_(){
  if(APP_MODE!=='admin' || !UI.adm.logged || !estacaoImpressao_()) return;
  (S.pedidos||[]).forEach(function(o){
    if(o.impresso || _jaImpressos[o.id] || ['em_preparo','pronto','saiu'].indexOf(o.status)<0) return;
    if(o.dia!==hoje()) return;
    _jaImpressos[o.id]=1;
    imprimirCupom(o,false);
    o.impresso=true; addHistSis_(o,'Cupom impresso no balcão');
    save();
  });
}
function addHistSis_(o,act){ o.historico=[{t:nowHM(),who:(UI.adm.user&&UI.adm.user.nome)||'Balcão',act:act}].concat(o.historico||[]); }
function ln2(a,b,w){ w=w||48; a=String(a); b=String(b); var sp=w-a.length-b.length; if(sp<1){ a=a.slice(0,Math.max(0,w-1-b.length)); sp=Math.max(1,w-a.length-b.length); } return a+new Array(sp+1).join(' ')+b; }
function foldAscii(s){ return String(s).normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/[^\x20-\x7E]/g,'?'); }
on('adm-estacao',function(){
  var on_=!estacaoImpressao_();
  try{ if(on_) localStorage.setItem(ESTACAOKEY,'1'); else localStorage.removeItem(ESTACAOKEY); }catch(e){}
  if(on_){ (S.pedidos||[]).forEach(function(o){ if(o.impresso) _jaImpressos[o.id]=1; }); }   // não reimprime o que já saiu
  toast(on_?'Impressão automática ligada neste aparelho':'Impressão automática desligada neste aparelho', on_?'ok':'info');
  render();
});

/* ===== CAIXA DO DIA ===== */
function metodoCaixa(o){ var p=(o&&o.pay)||{}; if(p.metodo==='pix')return 'pix'; if(p.metodo==='dinheiro')return 'dinheiro'; if(p.metodo==='cartao')return p.cartaoTipo==='debito'?'debito':(p.cartaoTipo==='credito'?'credito':'cartao'); return 'dinheiro'; }
function caixaDoDia(dia){
  dia=dia||hoje();
  var concl=(S.pedidos||[]).filter(function(p){return p.status==='concluido'&&p.dia===dia;});
  var val={pix:0,debito:0,credito:0,dinheiro:0,cartao:0}, qtd={pix:0,debito:0,credito:0,dinheiro:0,cartao:0};
  var tot=0, entN=0, retN=0;
  concl.forEach(function(p){ var k=metodoCaixa(p); val[k]+=p.total; qtd[k]++; tot+=p.total; if(p.tipo==='delivery') entN++; else retN++; });
  return {dia:dia,val:val,qtd:qtd,tot:tot,n:concl.length,entN:entN,retN:retN};
}
function caixaItens(dia){
  var concl=(S.pedidos||[]).filter(function(p){return p.status==='concluido'&&p.dia===dia;});
  var m={};
  concl.forEach(function(p){ (p.itens||[]).forEach(function(i){ var nome=i.nome+(i.varNome?' ('+i.varNome+')':''); m[nome]=(m[nome]||0)+(i.qty||1); }); });
  return Object.keys(m).map(function(k){return {nome:k,qty:m[k]};}).sort(function(a,b){return b.qty-a.qty || String(a.nome).localeCompare(String(b.nome));});
}
function fechamentoHTML(dia){
  var cx=caixaDoDia(dia), itens=caixaItens(dia);
  function l(a,b,bold){ return '<div class="tk-l">'+(bold?'<strong>'+esc(a)+'</strong><strong>'+esc(b)+'</strong>':'<span>'+esc(a)+'</span><span>'+esc(b)+'</span>')+'</div>'; }
  return '<div class="ticket"><h1>GORDINHA CONFEITARIA</h1><div class="tk-c tk-strong">FECHAMENTO DE CAIXA</div><div class="tk-c">'+esc(cx.dia)+' · emitido às '+nowHM()+'</div><hr>'+
    l('Dinheiro ('+cx.qtd.dinheiro+')',money(cx.val.dinheiro))+l('Pix na maquininha ('+cx.qtd.pix+')',money(cx.val.pix))+
    l('Cartão débito ('+cx.qtd.debito+')',money(cx.val.debito))+l('Cartão crédito ('+cx.qtd.credito+')',money(cx.val.credito))+
    (cx.qtd.cartao?l('Cartão sem tipo ('+cx.qtd.cartao+')',money(cx.val.cartao)):'')+'<hr>'+
    l('Entregas / Retiradas',cx.entN+' / '+cx.retN)+l('TOTAL ('+cx.n+' pedidos)',money(cx.tot),true)+'<hr>'+
    (itens.length?'<div class="tk-c tk-strong">ITENS VENDIDOS</div>'+itens.map(function(x){ return l(x.nome,x.qty+'x'); }).join('')+'<hr>':'')+
    '<div class="tk-l"><span>Conferido por:</span><span></span></div><br><div class="tk-c">______________________________</div></div>';
}
function imprimirFechamento(dia){
  var html=fechamentoHTML(dia);
  modal('<h2 class="center">Fechamento de caixa</h2>'+html+'<div class="sticky-cta"><button class="btn btn-primary btn-block" data-action="do-print-fech">'+ic('printer')+' Imprimir</button><button class="btn btn-ghost btn-block" style="margin-top:8px" data-action="close-modal">Fechar</button></div>',true);
  UI._fechHTML=html;
}
on('do-print-fech',function(){ if(UI._fechHTML) imprimirHTML_(UI._fechHTML); });
on('adm-fechamento',function(){ imprimirFechamento(hoje()); });

/* Cardápio (admin) */
function admCardapio(){
  var admin=isAdmin();
  var h='<div class="pagehead"><h2>Cardápio</h2><p>'+S.produtos.filter(function(p){return p.disp!=='oculto' && !catInterna_(p.cat);}).length+' produtos ativos</p></div>';
  if(admin) h+='<div class="row2"><button class="btn btn-primary" data-action="adm-novo-produto">'+ic('plus')+' Novo produto</button><button class="btn btn-ghost" data-action="adm-mais" data-m="categorias">'+ic('tag')+' Categorias</button></div><div class="sp-sm"></div>';
  else h+='<div class="notice info">'+ic('info')+'<div>Você (atendente) pode marcar o que acabou hoje (esgotado). Preço, foto e cadastro são com o dono.</div></div>';
  if(admin && !S.produtos.length) h+='<div class="notice info left">'+ic('info')+'<div><strong>Cardápio vazio.</strong> Toque em <strong>Novo produto</strong>: nome, preço, categoria e uma foto (pode ser do celular, o sistema ajusta o tamanho sozinho).</div></div>';
  catsOrd().forEach(function(c){
    var items=S.produtos.filter(function(p){return p.cat===c.id;}).sort(function(a,b){return a.ordem-b.ordem;});
    if(!items.length) return;
    h+='<div class="adm-sec-t">'+esc(c.nome)+' ('+items.length+')'+(c.oculta?' · <span class="tag">oculta</span>':'')+'</div>';
    h+='<div class="padm-grid">'+items.map(function(p){
      var on=p.disp==='disponivel';
      var nameCell='<div class="pa-b"'+(admin?' data-action="adm-edit-produto" data-id="'+p.id+'" style="cursor:pointer"':'')+'><div class="pa-n">'+esc(p.nome)+(p.disp==='oculto'?' <span class="tag">oculto</span>':(p.disp==='esgotado'&&!esgotadoPorEstoque(p))?' <span class="tag">esgotado</span>':(p.disp==='esgotado'&&!temEstoque(p))?' <span class="tag tag-qtd zero">acabou</span>':'')+(temEstoque(p)?' <span class="tag tag-qtd'+(estoqueDe(p)<=0?' zero':'')+'">'+(estoqueDe(p)>0?estoqueDe(p)+' disponíve'+(estoqueDe(p)===1?'l':'is'):'acabou · 0')+'</span>':'')+'</div><div class="pa-p">'+money(p.preco)+'</div></div>';
      if(temQtdOpcoes(p)) nameCell=nameCell.replace(/<\/div>$/, qtdsOpcoesHTML_(p)+'</div>');
      return '<div class="padm"><img class="pa-img" src="'+esc(prodImg(p))+'" alt="">'+nameCell+
        '<div class="switch'+(on?' on':'')+'" data-action="adm-toggle-disp" data-id="'+p.id+'" role="button" aria-label="Disponível hoje"></div></div>';
    }).join('')+'</div>';
  });
  return h;
}
function admCategorias(){
  var cs=catsOrd();
  var h='<div class="pagehead"><h2>Categorias</h2><p>Organize as seções do cardápio</p></div>';
  h+=cs.map(function(c,i){
    if(catInterna_(c.id)) return '<div class="padm"><div class="pa-b"><div class="pa-n">'+esc(c.nome)+' <span class="tag">só o dono vê</span></div><div class="pa-p muted">Define o que acompanha o Completo no almoço e na janta. Ajuste na aba Cardápio.</div></div></div>';
    return '<div class="padm"><div class="pa-b"><div class="pa-n">'+esc(c.nome)+(c.oculta?' <span class="tag">oculta</span>':'')+'</div><div class="pa-p muted">'+S.produtos.filter(function(p){return p.cat===c.id;}).length+' produto(s)</div></div>'+
      '<div class="cat-actions">'+
      '<button class="btn btn-sm btn-ghost" data-action="cat-up" data-id="'+c.id+'" aria-label="Subir"'+(i===0?' disabled':'')+'>'+ic('back','rot90')+'</button>'+
      '<button class="btn btn-sm btn-ghost" data-action="cat-down" data-id="'+c.id+'" aria-label="Descer"'+(i===cs.length-1?' disabled':'')+'>'+ic('chev','rot90')+'</button>'+
      '<button class="btn btn-sm btn-ghost" data-action="cat-ren" data-id="'+c.id+'" aria-label="Renomear">'+ic('edit')+'</button>'+
      '<div class="switch'+(!c.oculta?' on':'')+'" data-action="cat-oculta" data-id="'+c.id+'" role="button" aria-label="Visível"></div></div></div>';
  }).join('');
  h+='<button class="btn btn-ghost btn-block" style="margin-top:8px" data-action="cat-add">'+ic('plus')+' Nova categoria</button>';
  h+='<div class="notice info">'+ic('info')+'<div>Ocultar uma categoria some ela do cardápio do cliente sem apagar o histórico de pedidos.</div></div>';
  return h;
}
/* Promoções */
function admPromos(){
  var h='<div class="pagehead"><h2>Promoções e ofertas</h2><p>Combos, cupons e destaques que aparecem no app do cliente</p></div>';
  h+='<button class="btn btn-primary btn-block" data-action="adm-promo-novo">'+ic('plus')+' Nova promoção / combo</button><div class="sp-sm"></div>';
  if(!(S.promos||[]).length){ h+='<div class="empty">'+ic('percent','big')+'Nenhuma promoção cadastrada.</div>'; }
  else h+=S.promos.map(function(p){
    var img=promoImg_(p), it=promoItensTxt_(p), de=promoDe_(p);
    return '<div class="padm">'+(img?'<img class="pa-img" src="'+esc(img)+'" alt="">':'<div class="pa-img promo-mini">'+ic('percent')+'</div>')+
      '<div class="pa-b" data-action="adm-promo-edit" data-id="'+p.id+'" style="cursor:pointer"><div class="pa-n">'+esc(p.titulo)+(p.ativo?'':' <span class="tag">inativa</span>')+'</div><div class="pa-p">'+esc(it.length?it.join(' + '):(p.desc||''))+' · '+(de>r2(p.preco)?'<s class="muted">'+money(de)+'</s> ':'')+'<span class="gold">'+money(p.preco)+'</span></div></div>'+
      '<div class="switch'+(p.ativo?' on':'')+'" data-action="adm-promo-toggle" data-id="'+p.id+'" role="button" aria-label="Ativa"></div>'+
      '<button class="ci-trash" data-action="adm-promo-rm" data-id="'+p.id+'" aria-label="Excluir promoção" title="Excluir promoção">'+ic('trash')+'</button></div>';
  }).join('');
  h+='<div class="notice info">'+ic('info')+'<div>Promoções ativas aparecem em destaque no topo do cardápio. O cliente toca no cartão e o combo vai para a sacola com o preço da promoção; no painel o pedido chega com a etiqueta <strong>Promoção</strong>. Use a lixeira para excluir as que não vão voltar.</div></div>';
  return h;
}
// v6 (18/12): promoção com foto, itens do combo (do cardápio ou digitados), preço "de" e "por"
function openPromoForm_(p){
  UI.adm._pr = p ? JSON.parse(JSON.stringify(p)) : {id:null,titulo:'',desc:'',preco:'',precoDe:'',itens:[],foto:null,ativo:true};
  if(!Array.isArray(UI.adm._pr.itens)) UI.adm._pr.itens=[];
  modal(promoForm());
}
function capturePromoForm_(){ var e=UI.adm._pr; if(!e) return;
  if($('pr-t')) e.titulo=$('pr-t').value; if($('pr-d')) e.desc=$('pr-d').value; if($('pr-p')) e.preco=$('pr-p').value; if($('pr-de')) e.precoDe=$('pr-de').value; }
function promoForm(){
  var p=UI.adm._pr, novo=!p.id;
  var soma=0, todosDoCardapio=p.itens.length>0;
  p.itens.forEach(function(i){ var pr=i.prodId?prod(i.prodId):null; if(pr&&Number(pr.preco)>0) soma+=Number(pr.preco)*(Number(i.qty)||1); else todosDoCardapio=false; });
  var opts=S.produtos.filter(function(x){ return x.disp!=='oculto'; }).map(function(x){ return '<option value="'+esc(x.id)+'">'+esc(x.nome)+' · '+money(x.preco)+'</option>'; }).join('');
  var itens=p.itens.map(function(i,ix){ return '<div class="opt sel nohover"><span class="oname">'+((Number(i.qty)||1)>1?i.qty+'x ':'')+esc(i.nome)+'</span><button class="ci-trash sm" data-action="pr-rm-item" data-i="'+ix+'" aria-label="Tirar do combo">'+ic('trash')+'</button></div>'; }).join('');
  var img=p.foto?fotoUrl(p.foto):'';
  return '<h2>'+(novo?'Nova promoção':'Editar promoção')+'</h2>'+
    '<div class="pf-imgwrap">'+(img?'<img id="pr-img" src="'+esc(img)+'" alt="">':'<div class="pr-semfoto">'+ic('camera')+'<span>Foto da promoção (opcional)</span></div>')+
      '<div class="pf-imgbtns"><button class="btn btn-outline btn-sm" data-action="pr-foto">'+ic('camera')+' '+(img?'Trocar foto':'Adicionar foto')+'</button>'+(img?'<button class="btn btn-red btn-sm" data-action="pr-rm-foto">'+ic('trash')+' Remover foto</button>':'')+'</div></div>'+
    '<div class="field"><label>Título</label><input id="pr-t" value="'+esc(p.titulo)+'" placeholder="Ex.: Combo Natal"></div>'+
    '<div class="field"><label>Itens da promoção</label>'+(itens||'<div class="muted small2 mb6">Nenhum item ainda.</div>')+
      '<div class="pr-add"><select id="pr-prod"><option value="">Produto do cardápio...</option>'+opts+'</select><input id="pr-q" inputmode="numeric" value="1" aria-label="Quantidade"><button class="btn btn-outline btn-sm" data-action="pr-add-prod">'+ic('plus')+'</button></div>'+
      '<div class="pr-add"><input id="pr-livre" placeholder="Ou digite um item (ex.: 50 salgados mistos)"><button class="btn btn-outline btn-sm" data-action="pr-add-livre">'+ic('plus')+'</button></div></div>'+
    '<div class="field"><label>Descrição (opcional)</label><textarea id="pr-d" placeholder="Ex.: Válido até o Natal">'+esc(p.desc)+'</textarea></div>'+
    '<div class="row2"><div class="field"><label>Preço normal "de" (R$)</label><input id="pr-de" inputmode="decimal" value="'+esc(p.precoDe||'')+'" placeholder="'+(todosDoCardapio&&soma>0?esc(String(r2(soma)).replace('.',',')):'opcional')+'">'+
      (todosDoCardapio&&soma>0?'<div class="muted small2">Em branco: usa a soma dos itens ('+money(soma)+').</div>':'')+'</div>'+
    '<div class="field"><label>Preço da promoção "por" (R$)</label><input id="pr-p" inputmode="decimal" value="'+esc(p.preco)+'"></div></div>'+
    '<div class="sticky-cta"><button class="btn btn-primary btn-block" data-action="adm-promo-save">'+(novo?'Criar promoção':'Salvar')+'</button>'+
    (novo?'':'<button class="btn btn-red btn-block" style="margin-top:8px" data-action="adm-promo-rm" data-id="'+p.id+'">'+ic('trash')+' Excluir promoção</button>')+'</div>';
}

/* Mais */
function admMais(){
  var h='<div class="pagehead"><h2>Mais</h2><p>Configurações e relatórios</p></div>';
  var mods=ADM_MODS.filter(function(m){return modAllowed(m[0]);});
  h+='<div class="mod-grid">'+mods.map(function(m){ return '<button class="modrow" data-action="adm-mais" data-m="'+m[0]+'"><div class="m-ic">'+ic(m[1])+'</div><div><div class="m-t">'+m[2]+'</div><div class="m-s">'+m[3]+'</div></div><div class="m-ch">'+ic('chev')+'</div></button>'; }).join('')+'</div>';
  if(!isAdmin()) h+='<div class="notice info">'+ic('lock')+'<div>Os demais módulos (promoções, pagamentos, relatórios, clientes, equipe, entregas, marca) são exclusivos do dono.</div></div>';
  return h;
}
function admMaisModulo(m){
  var back='<div class="backbar"><button class="backbtn" data-action="adm-mais-back">'+ic('back')+' Voltar</button></div>';
  var fn={promocoes:admPromos,categorias:admCategorias,entregas:admEntregas,horarios:admHorarios,pagamentos:admPagamentos,impressao:admImpressao,relatorios:admRelatorios,clientes:admClientes,equipe:admEquipe,marca:admMarca}[m];
  return back+(fn?fn():'');
}
function admEntregas(){
  var l=S.loja, j=janelaEntrega(), ent=entregaAberta();
  var bairros=(S.bairros||[]).map(function(b,i){
    return '<div class="field" style="display:flex;gap:8px;align-items:flex-end">'+
      '<div style="flex:2"><label>Bairro</label><input id="bx-n'+i+'" value="'+esc(b.nome)+'"></div>'+
      '<div style="flex:1"><label>Taxa (R$)</label><input id="bx-t'+i+'" inputmode="decimal" value="'+esc(b.taxa!=null?b.taxa:'')+'"></div>'+
      '<div style="flex:1"><label>Mínimo (R$)</label><input id="bx-m'+i+'" inputmode="decimal" value="'+esc(b.min||'')+'"></div>'+
      '<button class="btn btn-ghost" data-action="adm-bairro-rm" data-i="'+i+'" aria-label="Remover">'+ic('trash')+'</button></div>';
  }).join('');
  return '<div class="pagehead"><h2>Entregas</h2><p>Horário, bairros, taxas e retirada</p></div>'+
    '<div class="notice '+(ent?'info':'warn')+'">'+ic('delivery')+'<div>Agora as entregas estão <strong>'+(ent?'ABERTAS':'FECHADAS')+'</strong>. Fora do horário e nos dias sem entrega, o cliente vê "Entregas indisponíveis" e pode pedir para retirar.</div></div>'+
    '<div class="bigopt'+(l.entregaPausada?' sel':'')+'" data-action="adm-toggle-entregas"><div class="bo-ic">'+ic(l.entregaPausada?'x':'delivery')+'</div><div><div class="bo-t">'+(l.entregaPausada?'ENTREGAS PAUSADAS':'Entregas seguindo o horário')+'</div><div class="bo-s">'+(l.entregaPausada?'Toque para reabrir as entregas':'Toque para pausar só as entregas (ex.: sem motoboy). A retirada continua.')+'</div></div></div>'+
    '<div class="card"><div class="field"><label>Dias de entrega</label><div class="filters" id="ent-dias">'+
      [1,2,3,4,5,6,0].map(function(n){ return '<button type="button" class="chip'+(diasEntrega().indexOf(n)>=0?' on':'')+'" data-action="adm-ent-dia" data-d="'+n+'">'+['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'][n]+'</button>'; }).join('')+
      '</div><div class="muted small2" style="margin-top:6px">Nos dias desmarcados o cliente só pode retirar na loja.</div></div>'+
      '<div class="field" style="display:flex;gap:8px"><div style="flex:1"><label>Entregas a partir de</label><input type="time" id="ent-ini" value="'+esc(j[0])+'"></div>'+
      '<div style="flex:1"><label>Até</label><input type="time" id="ent-fim" value="'+esc(j[1])+'"></div></div>'+
    '<div class="field"><label>Taxa padrão (R$), usada quando o bairro não tem taxa própria</label><input id="ent-taxa" inputmode="decimal" value="'+esc(l.taxaEntrega)+'"></div>'+
    '<div class="field"><label>Prazo estimado</label><input id="ent-prazo" value="'+esc(l.prazoEntrega||'')+'" placeholder="Ex.: 40-60 min"></div>'+
    '<div class="field"><label>Bairros atendidos</label><div class="muted small2 mb6">Com bairros cadastrados, o cliente escolhe da lista (e só pede para esses bairros). Sem nenhum, ele digita o bairro e vale a taxa padrão.</div></div>'+
    '<div id="bairros">'+bairros+'</div>'+
    '<button class="btn btn-ghost btn-block" data-action="adm-bairro-add">'+ic('plus')+' Adicionar bairro</button>'+
    '<div class="bigopt'+(l.retirada!==false?' sel':'')+'" data-action="adm-toggle-retirada" style="margin-top:10px"><div class="bo-ic">'+ic('store')+'</div><div><div class="bo-t">Retirada na loja</div><div class="bo-s">'+(l.retirada!==false?'Ativada':'Desligada')+'</div></div></div>'+
    '<button class="btn btn-primary btn-block" data-action="adm-save-entregas">Salvar entregas</button></div>';
}
function lerBairrosForm_(){
  var out=[];
  for(var i=0;;i++){ var n=$('bx-n'+i); if(!n) break; var nome=n.value.trim(); if(!nome) continue;
    var t=String($('bx-t'+i).value).replace(',','.'), m=String($('bx-m'+i).value).replace(',','.');
    out.push({nome:nome, taxa:t===''?null:(parseFloat(t)||0), min:parseFloat(m)||0}); }
  return out;
}
function admHorarios(){
  var l=S.loja, js=janelasLoja(), ab=lojaAberta();
  var linhas=js.map(function(w,i){
    return '<div class="field" style="display:flex;gap:8px;align-items:flex-end">'+
      '<div style="flex:1"><label>Abre</label><input type="time" id="jr-a'+i+'" value="'+esc(w[0])+'"></div>'+
      '<div style="flex:1"><label>Fecha</label><input type="time" id="jr-b'+i+'" value="'+esc(w[1])+'"></div>'+
      '<button class="btn btn-ghost" data-action="adm-jan-rm" data-i="'+i+'">Remover</button></div>';
  }).join('');
  return '<div class="pagehead"><h2>Horários</h2></div>'+
    '<div class="notice '+(ab?'info':'warn')+'">'+ic(ab?'checkc':'clock')+'<div>Agora a loja está <strong>'+(ab?'ABERTA':'FECHADA')+'</strong> (horário de Breu Branco/PA). Ela abre e fecha sozinha conforme as janelas abaixo.</div></div>'+
    '<div class="card"><div class="field"><label>Dias de funcionamento</label><div class="filters" id="loja-dias">'+
      [1,2,3,4,5,6,0].map(function(n){ return '<button type="button" class="chip'+(diasLoja().indexOf(n)>=0?' on':'')+'" data-action="adm-ent-dia" data-d="'+n+'">'+['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'][n]+'</button>'; }).join('')+
      '</div><div class="muted small2" style="margin-top:6px">Nos dias desmarcados a loja fica fechada o dia todo (sem retirada e sem entrega).</div></div>'+
    '<div class="field"><label>Janelas de funcionamento (nos dias marcados)</label></div><div id="janelas">'+linhas+'</div>'+
    '<button class="btn btn-ghost btn-block" data-action="adm-jan-add">'+ic('plus')+' Adicionar horário</button>'+
    '<div class="sp"></div><button class="btn btn-primary btn-block" data-action="adm-save-horarios">Salvar horários</button></div>'+
    '<div class="bigopt'+(pausaVale(l)?' sel':'')+'" data-action="adm-toggle-pausa"><div class="bo-ic">'+ic(pausaVale(l)?'x':'checkc')+'</div><div><div class="bo-t">'+(pausaVale(l)?'PAUSADA até '+horaPausa(l)+' (volta sozinha)':'Seguindo o horário automático')+'</div><div class="bo-s">'+(pausaVale(l)?'Toque para reabrir agora':'Toque para fechar agora. A pausa acaba sozinha no fim do turno')+'</div></div></div>'+
    '<div class="notice info">'+ic('info')+'<div>Fora do horário, o cliente monta o pedido, mas não consegue finalizar. A pausa serve para fechar antes por algum imprevisto e acaba sozinha no fim do dia. O horário das <strong>entregas</strong> fica em Mais → Entregas.</div></div>';
}
function admPagamentos(){
  var l=S.loja;
  function op(k,icn,t){ var on=l[k]!==false; return '<div class="bigopt'+(on?' sel':'')+'" data-action="adm-toggle-pag" data-k="'+k+'"><div class="bo-ic">'+ic(icn)+'</div><div><div class="bo-t">'+t+'</div><div class="bo-s">'+(on?'Aceitando':'Desligado')+'</div></div></div>'; }
  return '<div class="pagehead"><h2>Pagamentos</h2><p>Tudo é pago na entrega ou na retirada. O app não cobra nada.</p></div>'+
    '<div class="card">'+op('aceitaPix','pix','Pix na maquininha na hora da entrega')+op('aceitaCartao','card','Cartão na maquininha')+op('aceitaDinheiro','cash','Dinheiro')+
    '<button class="btn btn-primary btn-block" data-action="adm-save-pag">Salvar</button></div>'+
    '<div class="notice info">'+ic('info')+'<div>O sistema não guarda dados de cartão nem chave Pix: a cobrança é feita na maquininha.</div></div>';
}
function admImpressao(){
  var est=estacaoImpressao_();
  return '<div class="pagehead"><h2>Impressão</h2><p>Bematech MP-4200 TH no cabo, bobina 80 mm</p></div>'+
    '<div class="bigopt'+(est?' sel':'')+'" data-action="adm-estacao"><div class="bo-ic">'+ic('printer')+'</div><div><div class="bo-t">'+(est?'ESTE APARELHO IMPRIME os pedidos':'Este aparelho não imprime')+'</div><div class="bo-s">'+(est?'Ao aceitar (aqui ou no celular), o cupom sai na impressora deste computador. Toque para desligar.':'Ligue SÓ no computador do balcão, ligado à impressora.')+'</div></div></div>'+
    '<div class="card"><p class="muted" style="margin-top:0">Confira se o cupom sai certo na impressora:</p>'+
    '<button class="btn btn-primary btn-block" data-action="adm-test-print">'+ic('printer')+' Imprimir cupom de teste</button></div>'+
    '<div class="notice info left">'+ic('info')+'<div><strong>Para sair direto, sem abrir janela de impressão</strong> (feito uma vez no computador):<br>'+
      '1) No Windows, deixe a <strong>MP-4200 TH como impressora padrão</strong> (bobina 80 mm).<br>'+
      '2) Abra o painel pelo atalho <strong>"Gordinha Painel"</strong> da área de trabalho (Chrome com impressão direta).<br>'+
      '3) Aqui em cima, ligue <strong>"Este aparelho imprime"</strong>.</div></div>'+
    '<div class="notice warn">'+ic('warn')+'<div>Se o papel acabar ou embolar, use "Reimprimir cupom" no pedido. A 2ª via sai marcada como REIMPRESSÃO.</div></div>';
}
function isoDiasAtras_(n){ var d=new Date(Date.now()-n*864e5); return new Intl.DateTimeFormat('en-CA',{timeZone:'America/Belem',year:'numeric',month:'2-digit',day:'2-digit'}).format(d); }
function admRelatorios(){
  var per=UI.adm.relPer||'hoje';
  var agora=Date.now(), base;
  if(per==='hoje') base=S.pedidos.filter(function(p){ return p.dia===hoje(); });
  else {
    var rd=UI.adm.relDados;
    if(!rd || rd.per!==per || agora-rd.t>120000){
      if(!UI.adm._relBuscando){ UI.adm._relBuscando=true;
        apiGet('/admin/pedidos?de='+isoDiasAtras_(per==='7'?6:29)+'&ate='+hojeISO_(),true).then(function(r){ UI.adm._relBuscando=false; UI.adm.relDados={per:per,t:Date.now(),pedidos:(r&&r.pedidos)||[]}; if(UI.adm.mais==='relatorios') render(); }); }
      return '<div class="pagehead"><h2>Relatórios</h2></div><div class="filters">'+[['hoje','Hoje'],['7','7 dias'],['30','30 dias']].map(function(x){return '<button class="chip'+(per===x[0]?' on':'')+'" data-action="adm-rel-per" data-p="'+x[0]+'">'+x[1]+'</button>';}).join('')+'</div><div class="empty">'+ic('clock','big')+'Carregando os pedidos do período...</div>';
    }
    base=rd.pedidos;
  }
  var concl=base.filter(function(p){ return p.status==='concluido'; });
  var fat=concl.reduce(function(a,p){return a+p.total;},0);
  var ticket=concl.length?fat/concl.length:0;
  var canc=base.filter(function(p){return p.status==='recusado'||p.status==='cancelado';});
  var contagem={}; concl.forEach(function(p){ p.itens.forEach(function(i){ contagem[i.nome]=(contagem[i.nome]||0)+i.qty; }); });
  var rank=Object.keys(contagem).map(function(k){return [k,contagem[k]];}).sort(function(a,b){return b[1]-a[1];}).slice(0,5);
  var pag={pix:0,dinheiro:0,cartao:0}; concl.forEach(function(p){ pag[p.pay.metodo]=(pag[p.pay.metodo]||0)+1; });
  var deliv=concl.filter(function(p){return p.tipo==='delivery';}).length, ret=concl.length-deliv;
  var dias=[0,0,0,0,0,0,0]; concl.forEach(function(p){ dias[new Date(p.ts||agora).getDay()]+=p.total; });
  var maxd=Math.max.apply(null,dias.concat([1])); var nomes=['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'];
  var h='<div class="pagehead"><h2>Relatórios</h2><p>Só pedidos concluídos</p></div>';
  h+='<div class="filters">'+[['hoje','Hoje'],['7','7 dias'],['30','30 dias']].map(function(x){return '<button class="chip'+(per===x[0]?' on':'')+'" data-action="adm-rel-per" data-p="'+x[0]+'">'+x[1]+'</button>';}).join('')+'</div>';
  h+='<div class="kpi-grid">'+kpiPlain(money(fat),'Faturamento','tag',true)+kpiPlain(concl.length,'Pedidos','checkc')+kpiPlain(money(ticket),'Ticket médio','star')+kpiPlain(canc.length,'Recusados/cancel.','x')+'</div>';
  h+='<div class="adm-sec-t">Faturamento por dia</div><div class="card"><div class="chart">'+dias.map(function(v,i){ return '<div class="bar-wrap"><div class="bar" style="height:'+Math.round(v/maxd*100)+'%" title="'+money(v)+'"></div><small>'+nomes[i]+'</small></div>'; }).join('')+'</div>'+(fat===0?'<div class="empty" style="padding:12px">Sem faturamento no período.</div>':'')+'</div>';
  h+='<div class="admin-cols"><div><div class="adm-sec-t">Mais vendidos</div><div class="card">'+(rank.length?rank.map(function(r,i){return '<div class="rank"><span class="rn">'+(i+1)+'</span><div class="rb"><div class="rt">'+esc(r[0])+'</div><div class="rs">'+r[1]+' unidades</div></div></div>';}).join(''):'<div class="empty">Sem dados.</div>')+'</div></div>';
  h+='<div><div class="adm-sec-t">Por pagamento</div><div class="card"><div class="dp-line"><span>Pix na maquininha</span><strong>'+pag.pix+'</strong></div><div class="dp-line"><span>Dinheiro</span><strong>'+pag.dinheiro+'</strong></div><div class="dp-line"><span>Cartão</span><strong>'+pag.cartao+'</strong></div></div>'+
     '<div class="adm-sec-t">Entrega x Retirada</div><div class="card"><div class="dp-line"><span>Entrega</span><strong>'+deliv+'</strong></div><div class="dp-line"><span>Retirada</span><strong>'+ret+'</strong></div></div></div></div>';
  h+='<div class="adm-sec-t">Recusas e cancelamentos</div><div class="card">'+(canc.length?canc.slice(0,8).map(function(p){return '<div class="dp-line"><span>'+esc(p.id)+' · '+esc(p.dia)+'</span><span>'+esc(p.pay.motivoRecusa||(p.status==='cancelado'?'cancelado':'recusado'))+'</span></div>';}).join(''):'<div class="empty">Nenhuma.</div>')+'</div>';
  return h;
}
function admClientes(){
  var q=(UI.adm.cliQ||'').trim().toLowerCase(), f=UI.adm.cliFilter||'todos';
  var lista=S.clientes.filter(function(c){
    if(q && (c.nome+' '+c.tel).toLowerCase().indexOf(q)<0) return false;
    var s=clienteStats(c.tel);
    if(f==='novos') return diaBR_(c.criadoEm)===hoje();
    if(f==='compraram') return s.concl>=1;
    if(f==='recorrentes') return s.concl>=2;
    if(f==='sem') return s.total===0;
    if(f==='bloq') return c.bloq;
    return true;
  });
  var recorrentes=S.clientes.filter(function(c){return clienteStats(c.tel).concl>=2;}).length;
  var h='<div class="pagehead"><h2>Clientes</h2><p>'+S.clientes.length+' na base · '+recorrentes+' recorrentes (pedidos das últimas 48h)</p></div>';
  h+='<div class="search">'+ic('search')+'<input placeholder="Buscar por nome ou telefone..." value="'+esc(UI.adm.cliQ||'')+'" data-oninput="cli-busca"></div>';
  h+='<div class="filters">'+[['todos','Todos'],['novos','Novos'],['compraram','Compraram'],['recorrentes','Recorrentes'],['sem','Sem pedidos'],['bloq','Bloqueados']].map(function(x){return '<button class="chip'+(f===x[0]?' on':'')+'" data-action="adm-cli-filter" data-f="'+x[0]+'">'+x[1]+'</button>';}).join('')+'</div>';
  if(!lista.length){ h+='<div class="empty">Nenhum cliente neste filtro.</div>'; return h; }
  h+='<div class="cli-grid">'+lista.map(function(c){ var s=clienteStats(c.tel);
    return '<button class="clirow" data-action="adm-cliente" data-tel="'+esc(c.tel)+'"><div class="cl-av">'+esc((c.nome||'?').charAt(0).toUpperCase())+'</div>'+
      '<div><div class="cl-n">'+esc(c.nome)+(c.bloq?' <span class="tag">bloqueado</span>':'')+'</div><div class="cl-s">'+esc(maskTel(c.tel))+' · '+s.concl+' pedido(s)</div></div>'+
      '<div class="cl-r"><b>'+money(s.gasto)+'</b><div class="muted small2">gasto</div></div></button>';
  }).join('')+'</div>';
  return h;
}
function admEquipe(){
  return '<div class="pagehead"><h2>Equipe</h2><p>Quem acessa o painel</p></div>'+
    S.equipe.map(function(u){ return '<div class="clirow"><div class="cl-av">'+esc(u.nome.charAt(0))+'</div><div><div class="cl-n">'+esc(u.nome)+'</div><div class="cl-s">@'+esc(u.user)+' · '+(u.papel==='admin'?'Dono (acesso total)':'Atendente (pedidos e cardápio do dia)')+'</div></div></div>'; }).join('')+
    '<div class="notice info">'+ic('lock')+'<div>A senha é conferida pelo servidor e não fica guardada no app. O atendente não mexe em Pix, horários, taxas nem promoções.</div></div>'+
    '<div class="card"><h4 style="margin:0 0 8px">Trocar minha senha</h4>'+
    '<div class="field"><label>Senha atual</label><input id="eq-atual" type="password" autocomplete="current-password"></div>'+
    '<div class="field"><label>Nova senha (mínimo 8 caracteres)</label><input id="eq-nova" type="password" autocomplete="new-password"></div>'+
    '<div class="field"><label>Repita a nova senha</label><input id="eq-nova2" type="password" autocomplete="new-password"></div>'+
    '<button class="btn btn-primary btn-block" data-action="adm-trocar-senha">Salvar nova senha</button>'+
    '<p class="muted small2" style="margin:8px 0 0">Ao trocar, os outros aparelhos logados com esta conta saem e precisam entrar com a senha nova.</p></div>';
}
on('adm-trocar-senha',function(){
  var a=$('eq-atual').value, n=$('eq-nova').value, n2=$('eq-nova2').value;
  if(!a||!n){ toast('Preencha a senha atual e a nova','err'); return; }
  if(n.length<8){ toast('A nova senha precisa de pelo menos 8 caracteres','err'); return; }
  if(n!==n2){ toast('As duas senhas novas não são iguais','err'); return; }
  apiCall('POST','/admin/senha',{atual:a,nova:n},true).then(function(res){
    if(res.status===200){ $('eq-atual').value=''; $('eq-nova').value=''; $('eq-nova2').value=''; toast('Senha trocada','ok'); return; }
    if(res.status===403){ toast('Senha atual errada','err'); return; }
    toast('Não consegui trocar agora. Tente de novo.','err');
  });
});
function admMarca(){
  var l=S.loja;
  return '<div class="pagehead"><h2>Marca</h2></div>'+
    '<div class="card"><div class="mk-logo-wrap"><img id="mk-logo" src="assets/logo-gordinha.jpg" alt=""></div>'+
    '<div class="field" style="margin-top:12px"><label>Nome exibido</label><input id="mk-nome" value="'+esc(l.nome)+'"></div>'+
    '<div class="field"><label>Banner promocional (texto)</label><input id="mk-banner" value="'+esc(l.banner)+'" placeholder="Ex.: Peça pelo app e ganhe brinde"></div>'+
    '<div class="field"><label>Endereço (aparece na retirada)</label><input id="mk-end" value="'+esc(l.endereco)+'"></div>'+
    '<div class="field"><label>Instagram</label><input id="mk-insta" value="'+esc(l.instagram||'')+'"></div>'+
    '<div class="field"><label>WhatsApp oficial</label><input id="mk-whats" value="'+esc(l.whats)+'"></div>'+
    '<button class="btn btn-primary btn-block" data-action="adm-save-marca">Salvar</button></div>';
}

/* ============================================================================
   HANDLERS — CLIENTE
   ============================================================================ */
on('cli-go',function(d){ UI.cli.screen=d.s; render(); var sc=document.querySelector('.scroll'); if(sc)sc.scrollTop=0; window.scrollTo(0,0); });
on('cli-search',function(d,t){ UI.cli.q=t.value; var l=$('menu-list'); if(l) l.innerHTML=menuInner(); var cc=$('cli-cats'); if(cc) cc.innerHTML=catsChips(); });
on('cli-cat',function(d){ UI.cli.cat=d.c; UI.cli.q=''; render(); });
on('cli-prod',function(d){ abrirProduto(d.id); });
on('cli-promo',function(d){ abrirPromo(d.id); });
on('promo-qty',function(d){ if(!prSel) return; prSel.qty=Math.max(1,Math.min(99,prSel.qty+(+d.d))); patchPromo_(); });
on('promo-obs',function(d,t){ if(prSel) prSel.obs=t.value; });
on('promo-add',function(){
  var pr=prSel&&promo(prSel.id); if(!pr||!pr.ativo){ toast('Esta promoção terminou','info'); closeModal(); return; }
  var item={promoId:pr.id, prodId:'', nome:pr.titulo, cat:'', hue:330, foto:pr.foto||null, base:r2(pr.preco), varNome:'', inclui:[], adics:[], itensPromo:promoItensTxt_(pr), qty:prSel.qty, obs:prSel.obs||'', preco:r2(pr.preco)};
  if(prSel.edit!=null){ UI.cart[prSel.edit]=item; toast('Combo atualizado','ok'); }
  else { UI.cart.push(item); toast(prSel.qty+'x '+pr.titulo+' na sacola','ok'); }
  saveCliente(); closeModal(); render();
});
on('cart-edit',function(d){ var i=+d.i; var it=UI.cart[i]; if(!it) return; if(it.promoId) abrirPromo(it.promoId,i); else abrirProduto(it.prodId,i); });
on('pd-var',function(d){ pdSel.varIdx=+d.v; var p=prod(UI._pdId); if(p) ajustaQtdSel_(p); patchPd(); });
on('pd-feijao',function(d){ pdSel.feijao=d.f; patchPd(); });
on('pd-arroz',function(d){ pdSel.arroz=d.f; patchPd(); });
on('pd-sabor',function(d){ pdSel.sabor=d.f; var p=prod(UI._pdId); if(p) ajustaQtdSel_(p); patchPd(); });
on('ver-img',function(d){
  if(!d.src) return;
  modal('<div class="imgzoom-wrap" data-action="img-zoom"><img class="imgzoom" src="'+esc(d.src)+'" alt="Comprovante"></div>'+
    '<div class="imgzoom-cap">'+ic('search')+' Toque na imagem para ampliar ou reduzir</div>'+
    '<div class="sticky-cta"><button class="btn btn-ghost btn-block" data-action="close-modal">Fechar</button></div>', true);
});
on('img-zoom',function(d,t){ if(t) t.classList.toggle('zoomed'); });
on('pd-adic',function(d){ var g=+d.g, i=+d.i, dd=+d.d; var p=prod(UI._pdId); if(!p)return; var gr=(p.grupos||[])[g]; if(!gr)return;
  var git=gr.itens[i]; if(dd>0 && git && adicEsgotado_(git.nome)){ toast(git.nome+' está esgotado hoje','err'); return; }
  pdSel.g[g]=pdSel.g[g]||{}; var cur=pdSel.g[g][i]||0;
  if(dd>0 && gr.max>0 && grpSum(g)>=gr.max){ toast('Você pode escolher até '+gr.max+' em '+gr.nome,'err'); return; }
  var nv=cur+dd; if(nv<0)nv=0; pdSel.g[g][i]=nv; patchPd(); });
on('pd-qty',function(d){ var p=prod(UI._pdId), n=p?maxQtdSel_(p):null, q=Math.max(1,pdSel.qty+(+d.d));
  if(n!=null && q>n){ q=Math.max(1,n); toast(n===1?'Só resta 1 unidade':'Só restam '+n+' unidades','info'); }
  pdSel.qty=q; patchPd(); });
on('pd-obs',function(d,t){ pdSel.obs=t.value; });
function patchPd(){ var p=prod(UI._pdId); if(!p) return; var m=document.querySelector('#modal-root .modal'); if(!m) return;
  m.innerHTML='<div class="modal-grip"></div><button class="modal-x" data-action="close-modal" aria-label="Fechar">'+ic('x')+'</button>'+pdHTML(p); }
on('pd-add',function(d){
  var p=prod(d.id); if(!p) return;
  if(p.disp==='esgotado'){ closeModal(); toast(p.nome+' acabou de esgotar','info'); render(); return; }   // v13: esgotou com a tela do produto aberta
  var vars=pdVars(p), varNome='', varBase=false, inclui=[], base=p.preco;
  if(vars){ if(pdSel.varIdx<0){ toast('Escolha uma opção','err'); return; } var v=vars[pdSel.varIdx]; varBase=!!v._base; varNome=varBase?(p.nomeBase||''):v.nome; inclui=inclusosDe_(v).lista.slice(); base=varPreco(v); }
  var adics=[];
  (p.grupos||[]).forEach(function(gr,gi){ var sel=pdSel.g[gi]||{}; gr.itens.forEach(function(it,ii){ var q=sel[ii]||0; if(q>0 && !adicEsgotado_(it.nome)) adics.push({nome:it.nome,preco:it.preco,qty:q}); }); });
  var unit=base+adics.reduce(function(a,x){return a+x.preco*x.qty;},0);
  var feijao=(vars&&vars[pdSel.varIdx])?feijaoEscolhido_(inclusosDe_(vars[pdSel.varIdx])):null;
  var arroz=(vars&&vars[pdSel.varIdx])?arrozEscolhido_(inclusosDe_(vars[pdSel.varIdx])):null;
  var sabor=(p.sabores&&p.sabores.length)?(pdSel.sabor||primeiroSaborDisp(p)):null;
  if(sabor && qtdSab(p,sabor)===0){ toast('O sabor '+sabor+' esgotou. Escolha outro.','err'); return; }
  var item={prodId:p.id,nome:p.nome,cat:p.cat,hue:p.hue,foto:p.foto,base:base,varNome:varNome,varBase:varBase,inclui:inclui,adics:adics,arroz:arroz,feijao:feijao,sabor:sabor,qty:pdSel.qty,obs:pdSel.obs,preco:unit};
  if(pdSel.edit!=null){ UI.cart[pdSel.edit]=item; toast('Item atualizado','ok'); }
  else { UI.cart.push(item); toast(pdSel.qty+'x '+p.nome+' na sacola','ok'); }
  saveCliente(); closeModal(); render();
});
on('cart-inc',function(d){ UI.cart[+d.i].qty++; saveCliente(); render(); });
on('cart-dec',function(d){ var i=+d.i; if(UI.cart[i].qty>1){ UI.cart[i].qty--; saveCliente(); render(); } else H['cart-rm'](d); });
on('cart-rm',function(d){ var i=+d.i; var it=UI.cart[i]; if(!it) return;
  confirmar('Remover item?','Remover "'+it.nome+'" da sacola?','Remover',function(){ UI.cart.splice(i,1); saveCliente(); render(); toast('Item removido','info'); },true); });
function revalidarCarrinho(){
  var avisos=[];
  for(var i=UI.cart.length-1;i>=0;i--){
    var it=UI.cart[i];
    if(it.promoId){   // combo/promoção: vale o preço atual da promoção, se ela continuar ativa
      var pr=promo(it.promoId);
      if(!pr || !pr.ativo){ avisos.push(it.nome+': a promoção terminou'); UI.cart.splice(i,1); continue; }
      it.nome=pr.titulo; it.base=r2(pr.preco); it.preco=r2(pr.preco); it.itensPromo=promoItensTxt_(pr); it.foto=pr.foto||null; continue;
    }
    var p=prod(it.prodId);
    if(!p || p.disp!=='disponivel'){ avisos.push(it.nome+' saiu do cardápio'); UI.cart.splice(i,1); continue; }
    var base=Number(p.preco)||0;
    if(p.variacoes&&p.variacoes.length){
      if(it.varBase || !it.varNome){ if(!(Number(p.preco)>0)){ avisos.push(it.nome+': escolha a opção de novo'); UI.cart.splice(i,1); continue; } it.varNome=p.nomeBase||''; it.varBase=true; }
      else { var v=p.variacoes.filter(function(x){return x.nome===it.varNome;})[0]; if(!v){ avisos.push(it.nome+' ('+it.varNome+') saiu do cardápio'); UI.cart.splice(i,1); continue; } base=varPreco(v); }
    }
    (it.adics||[]).forEach(function(a){ (p.grupos||[]).forEach(function(g){ (g.itens||[]).forEach(function(x){ if(x.nome===a.nome) a.preco=Number(x.preco)||0; }); }); });
    it.base=base;
    var novo=r2(base+(it.adics||[]).reduce(function(a,x){return a+x.preco*(x.qty||1);},0));
    if(novo!==it.preco){ it.preco=novo; }
  }
  return avisos;
}
on('cart-continuar',function(){
  if(!UI.cart.length){ toast('Sua sacola está vazia','err'); return; }
  var av=revalidarCarrinho();
  if(av.length){ render(); toast(av[0],'info'); if(!UI.cart.length) return; }
  if(S.loja.minPedido>0 && cartSubtotal()<S.loja.minPedido){ toast('Pedido mínimo de '+money(S.loja.minPedido),'err'); render(); return; }
  UI.cli.screen='receber'; render();
});
on('chk-modo',function(d){
  if(d.m==='delivery' && !entregaAberta()){ avisoEntregaFechada_(); return; }   // pop-up "Entregas indisponíveis" (pedido dos donos)
  closeModal(); UI.chk.modo=d.m; UI.cli.screen=(d.m==='delivery'?'endereco':'dados'); render();
});
on('chk-endsalvo',function(d){ var e=UI.me.enderecos[+d.i]; UI.chk.bairro=e.bairro||''; UI.chk.rua=e.rua||''; UI.chk.numero=e.numero||''; UI.chk.comp=e.comp||''; UI.chk.ref=e.ref||''; render(); });
on('chk-f',function(d,t){ UI.chk[d.k]=t.value; });
on('chk-bairro',function(d,t){ UI.chk.bairro=t.value; var el=$('chk-taxa'); if(el) el.textContent=bairro(t.value)?money(chkTaxaDe_(t.value)):'escolha o bairro'; });
on('chk-endok',function(){
  var c=UI.chk;
  if(!(c.bairro||'').trim()){ toast('Informe o bairro','err'); return; }
  if(temBairros_() && !bairro(c.bairro)){ toast('Escolha o bairro na lista','err'); return; }
  if(!(c.rua||'').trim()){ toast('Informe a rua ou avenida','err'); return; }
  if(!(c.numero||'').trim()){ toast('Informe o número','err'); return; }
  if(!(c.ref||'').trim()){ toast('Informe um ponto de referência','err'); return; }
  if(seFechado_('chk-endok')) return;
  if(!entregaAberta()){ avisoEntregaFechada_(); return; }
  UI.cli.screen='dados'; render();
});
on('chk-dadosok',function(){
  var c=UI.chk;
  var nome=(c.nome||UI.me.nome||'').trim(), whats=(c.whats||UI.me.tel||'').trim();
  if(!nome){ toast('Informe seu nome','err'); return; }
  if(!telValido(whats)){ toast('Cadastre um WhatsApp válido com DDD: a confeitaria precisa dele para avisar sobre o pedido','err'); return; }
  c.nome=nome; c.whats=whats;
  if(seFechado_('chk-dadosok')) return;
  UI.cli.screen='pagamento'; render();
});
on('chk-pay',function(d){ UI.chk.pay=d.p; render(); });
on('chk-cpfnota',function(d,t){ UI.chk.cpfNaNota=!!t.checked; persistChk(); });
on('cli-cpf-add',function(){ UI.cli.voltar='pagamento'; persistChk(); UI.cli.screen='perfil'; render(); setTimeout(function(){ var i=$('me-cpf'); if(i&&!i.disabled) i.focus(); },50); });
/* cadastro pendente (fluxo desenhado pelo Eduardo): no "Realizar pedido", se faltar o aceite dos termos,
   mostra o aviso, leva ao perfil e, depois de salvar, volta para a finalização com a sacola intacta */
function avisoCadastroPendente_(){
  modal('<div class="center">'+ic('user','xl gold')+'<h2 style="margin-top:6px">Cadastro pendente</h2>'+
    '<p style="color:var(--text2)">Para concluir o seu pedido, falta aceitar os Termos de Uso e a Política de Privacidade. Leva poucos segundos e a sua sacola continua salva.</p></div>'+
    '<div class="sticky-cta"><button class="btn btn-primary btn-block" data-action="cadastro-concluir">Concluir cadastro</button>'+
    '<button class="btn btn-ghost btn-block" style="margin-top:8px" data-action="close-modal">Agora não</button></div>',true);
}
on('cadastro-concluir',function(){ closeModal(); UI.cli.voltar='pagamento'; persistChk(); UI.cli.screen='perfil'; render(); var sc=document.querySelector('.scroll'); if(sc) sc.scrollTop=0; });
on('voltar-pedido',function(){
  if(CLOUD && !UI.me.termos){ toast('Aceite os termos para continuar o pedido','err'); return; }
  var i=$('me-cpf'); if(i && i.value.replace(/\D/g,'').length){ H['me-cpf-salvar']({volta:1}); return; }
  UI.cli.voltar=null; UI.cli.screen=UI.cart.length?'pagamento':'home'; render();
});
on('chk-finalizar',function(){
  var c=UI.chk;
  if(seFechado_('chk-finalizar')) return;
  if(!c.pay || !PAG_OPCOES[c.pay]){ toast('Escolha a forma de pagamento','err'); return; }
  if(c.modo==='delivery' && !entregaAberta()){ avisoEntregaFechada_(); return; }
  if(CLOUD && !UI.me.termos){ avisoCadastroPendente_(); return; }
  var av=revalidarCarrinho();
  if(av.length){ toast(av[0]+'. Confira a sacola.','err'); UI.cli.screen='carrinho'; render(); return; }
  if(c.modo==='delivery'){ var b=bairro(c.bairro); if(b&&b.min>0&&cartSubtotal()<b.min){ toast('Pedido mínimo de '+money(b.min)+' para '+c.bairro,'err'); return; } }
  criarPedido();
});
function criarPedido(){
  var c=UI.chk, sub=cartSubtotal(), taxa=chkTaxa();
  var endComp = c.modo==='delivery' ? ((c.rua||'')+', '+(c.numero||'')) : '';
  var ped={ tel:c.whats, nome:c.nome, tipo:c.modo,
    bairro:c.modo==='delivery'?c.bairro:'', rua:c.modo==='delivery'?c.rua:'', numero:c.modo==='delivery'?c.numero:'', end:endComp, comp:c.comp||'', ref:c.ref||'',
    itens:JSON.parse(JSON.stringify(UI.cart)).map(function(i){ delete i.foto; return i; }), subtotal:sub, taxa:taxa, desconto:0, total:sub+taxa, obs:c.obs||'',
    pay:{ metodo:c.pay, label:PAG_OPCOES[c.pay].t, status:'pendente', troco:c.pay==='dinheiro'?(c.troco||''):'' },
    cpfNaNota: !!(UI.me.cpf && c.cpfNaNota!==false),
    status:'aguardando_aceite', criadoEm:nowHM(), dia:hoje(), ts:Date.now(),
    historico:[{t:nowHM(),who:'Cliente',act:'Pedido criado'}], reimpressoes:0, cid:c.cid||(c.cid=uid('c')) };
  UI.me.nome=c.nome; UI.me.tel=c.whats;
  if(c.modo==='delivery'&&c.rua){ var ex=(UI.me.enderecos||[]).filter(function(e){return e.rua===c.rua&&e.numero===c.numero;})[0]; if(!ex) UI.me.enderecos.unshift({bairro:c.bairro,rua:c.rua,numero:c.numero,comp:c.comp,ref:c.ref,end:endComp}); }
  persistLocal(); persistChk();
  if(CLOUD){
    UI.cli.screen='enviando'; render();
    garantirTokenCliente_(c.whats,c.nome).then(function(g){
      if(!g.ok){ UI.cli.screen='dados'; render(); toast(msgErroLoginCli_(g.erro),'err'); return; }
      criarPedidoCloud_(ped,0);
    });
    return ped;
  }
  var nPed=++seedCounter; ped.id='#'+(nPed<10?'0':'')+nPed; S.pedidos.unshift(ped);
  limparCheckout_(ped); UI.curOrder=ped.id; UI.cli.screen='confirmado'; save(); render();
  return ped;
}
function limparCheckout_(ped){
  UI.cart=[]; UI.cupom=null;
  UI.chk={modo:null,bairro:'',rua:'',numero:'',comp:'',ref:'',nome:ped.nome,whats:ped.tel,pay:null,troco:'',obs:'',cpfNaNota:true,cid:null};
  try{ localStorage.removeItem(CHKKEY); }catch(e){}
  persistLocal();
}
function cliEnviando(){
  return '<div class="pagehead"><h2>Enviando seu pedido...</h2></div>'+
    '<div class="notice info left">'+ic('clock')+'<div>Só um instante, estamos registrando seu pedido na confeitaria. Não feche o app.</div></div>';
}
// O servidor recusou o pedido por regra. Mostra o motivo e devolve true.
function recusaPedido_(res){
  var e=res&&res.json&&res.json.error;
  if(res.status===403 && e==='loja_fechada'){ UI.cli.screen='pagamento'; render(); toast('Infelizmente estamos fechados no momento','err'); return true; }
  if(res.status===403 && e==='entrega_fechada'){ UI.cli.screen='receber'; render(); pullCardapio(); avisoEntregaFechada_(); return true; }
  if(res.status===403 && e==='termos_pendentes'){ UI.me.termos=false; persistLocal(); UI.cli.screen='pagamento'; render(); avisoCadastroPendente_(); return true; }
  if(res.status===403 && e==='bloqueado'){ UI.cli.screen='pagamento'; render(); toast('Não foi possível concluir o pedido. Fale com a confeitaria pelo WhatsApp.','err'); return true; }
  if(res.status===403 && e==='whats_diferente'){ UI.cli.screen='dados'; render(); toast('Confira o WhatsApp do pedido e tente de novo.','err'); return true; }
  if(res.status===400 && e==='endereco_obrigatorio'){ UI.cli.screen='endereco'; render(); toast('Confira o endereço de entrega.','err'); return true; }
  if(res.status===429){ UI.cli.screen='pagamento'; render(); toast('Muitas tentativas seguidas. Aguarde alguns minutos.','err'); return true; }
  if(res.status===400 && res.json && res.json.erros && res.json.erros.length){
    pullCardapio(); UI.cli.screen=/bairro|área/i.test(res.json.erros[0])?'endereco':'carrinho'; render(); toast(res.json.erros[0]+'. Confira.','err'); return true;
  }
  return false;
}
function criarPedidoCloud_(ped,tent){
  apiCall('POST','/pedido',{pedido:ped},true).then(function(res){
    var r=res.json;
    if(res.status===200&&r&&r.ok&&r.id){
      var srv=r.pedido||ped; srv.id=r.id;   // vale o pedido do SERVIDOR (preço conferido lá)
      S.pedidos=S.pedidos.filter(function(x){ return x.id!==srv.id; }); S.pedidos.unshift(srv);
      UI.curOrder=r.id; limparCheckout_(ped);
      lastRev=null; cloudPull();
      UI.cli.screen='confirmado'; render();
      return;
    }
    if(recusaPedido_(res)) return;
    if(res.status===401){ cliLoginServidor_(ped.tel,ped.nome).then(function(g){ if(g.ok && tent<4) criarPedidoCloud_(ped,tent+1); else { UI.cli.screen='dados'; render(); toast(msgErroLoginCli_(g.erro),'err'); } }); return; }
    if(tent<4){ setTimeout(function(){ criarPedidoCloud_(ped,tent+1); }, 1500); return; }   // mesmo cid: o servidor não duplica
    UI.cli.screen='pagamento'; render();
    toast('Sem conexão. Seu pedido NÃO foi enviado. Tente de novo em instantes.','err');
  });
}
on('cli-track',function(d){ UI.curOrder=d.id; UI.cli.screen='track'; render(); });
on('cli-repetir',function(d){
  var o=order(d.id); if(!o) return;
  o.itens.forEach(function(i){ var c=JSON.parse(JSON.stringify(i)), p=c.promoId?null:prod(c.prodId); if(p){ c.foto=p.foto; c.cat=p.cat; c.hue=p.hue; } UI.cart.push(c); });
  var av=revalidarCarrinho();
  saveCliente(); UI.cli.screen='home'; render();
  toast(av.length?('Itens adicionados. '+av[0]):'Itens adicionados à sacola','ok');
});
on('cli-cancelar',function(d){
  var o=order(d.id); if(!o) return;
  if(o.status!=='aguardando_aceite'){ toast('Não dá mais para cancelar','err'); return; }
  confirmar('Cancelar pedido?','O pedido '+o.id+' será cancelado.','Cancelar pedido',function(){
    if(!CLOUD){ o.status='cancelado'; o.historico.unshift({t:nowHM(),who:'Cliente',act:'Cancelou o pedido'}); save(); toast('Pedido cancelado','info'); render(); return; }
    alterarMeuPedido_(o,'cancelar',{},'Pedido cancelado','Não dá mais para cancelar: a confeitaria já aceitou o pedido.');
  },true);
});
// cancelar o PRÓPRIO pedido: quem altera é o servidor (confere se o pedido é deste WhatsApp)
function alterarMeuPedido_(o,acao,body,msgOk,msgNao){
  apiCall('POST','/pedido/'+encodeURIComponent(o.id)+'/'+acao,body,true).then(function(res){
    if(res.status===200 && res.json && res.json.pedido){
      var srv=res.json.pedido; S.pedidos=S.pedidos.map(function(x){ return x.id===srv.id?srv:x; });
      persistLocal(); toast(msgOk,acao==='cancelar'?'info':'ok'); render(); return;
    }
    if(res.status===409){ toast(msgNao,'err'); lastRev=null; cloudPull(); return; }
    toast('Sem conexão. Tente de novo em instantes.','err');
  });
}
on('cli-login-f',function(d,t){ UI.login=UI.login||{}; UI.login[d.k]=t.value; });
on('cli-login',function(){
  var L=UI.login||{}; var nome=(L.nome||'').trim().replace(/\s+/g,' '); var whats=(L.whats||'').trim();
  if(nome.split(' ').length<2 || nome.replace(/\s/g,'').length<3){ toast('Digite seu nome completo (nome e sobrenome)','err'); return; }
  if(!telValido(whats)){ toast('Digite um WhatsApp válido com DDD','err'); return; }
  function entrarNovo(cli){ UI.me.nome=nome; UI.me.tel=whats; UI.me.enderecos=[]; contaDoServidor_(cli||{}); persistLocal(); UI.login=null; UI.cli.screen='home'; render(); toast('Cadastro feito! Bem-vindo(a), '+nome.split(' ')[0]+'!','ok'); talvezPedirTermos_(true); }
  function entrarExistente(cli){ UI.me.nome=cli.nome||nome; UI.me.tel=whats; UI.me.enderecos=Array.isArray(cli.enderecos)?cli.enderecos:[]; contaDoServidor_(cli); persistLocal(); UI.login=null; UI.cli.screen='home'; render(); toast('Bem-vindo(a) de volta, '+(UI.me.nome.split(' ')[0])+'!','ok'); talvezPedirTermos_(true); }
  if(!CLOUD){ entrarNovo(); return; }
  // quem confere o WhatsApp + nome é o SERVIDOR (antes o app baixava o cadastro de qualquer número pra comparar)
  cliLoginServidor_(whats,nome).then(function(g){
    if(!g.ok){ toast(msgErroLoginCli_(g.erro),'err'); return; }
    var cli=g.cliente||{};
    S.pedidos=[]; lastRev=null;   // troca de conta: some com os pedidos da conta anterior
    if(g.novo) entrarNovo(cli); else entrarExistente(cli);
    cloudPull();
  });
});
on('cli-logout',function(){ confirmar('Sair da conta?','Seus dados continuam salvos. Você pode entrar de novo com o mesmo WhatsApp e nome.','Sair',function(){ UI.me={nome:'',tel:'',enderecos:[],cpf:'',termos:false}; UI.cart=[]; UI.login=null; UI.cli.screen='home'; S.pedidos=[]; try{ localStorage.removeItem(CLITOKKEY); localStorage.setItem(LSKEY, JSON.stringify(cacheLeve_(S))); }catch(e){} persistLocal(); render(); },false); });
on('me-f',function(d,t){ UI.me[d.k]=t.value; });
on('me-salvar',function(){
  var s=cliTok_();
  if(CLOUD && s && s.w!==telDig(UI.me.tel)){   // trocou o WhatsApp: entra com o número novo (o servidor confere o nome)
    if(!telValido(UI.me.tel)){ toast('Digite um WhatsApp válido com DDD','err'); return; }
    cliLoginServidor_(UI.me.tel,UI.me.nome).then(function(g){
      if(!g.ok){ toast(msgErroLoginCli_(g.erro),'err'); return; }
      S.pedidos=[]; lastRev=null; saveCliente(); cloudPull(); toast('Dados salvos','ok'); render();
    });
    return;
  }
  saveCliente(); toast('Dados salvos','ok'); render();
});
/* ---- termos e CPF ---- */
// copia o que o servidor diz da conta (CPF só mascarado; termos aceitos na versão atual?)
function contaDoServidor_(cli){
  if(!cli) return;
  if(typeof cli.termosAceitos==='boolean') UI.me.termos=cli.termosAceitos;
  if(typeof cli.cpf==='string') UI.me.cpf=cli.cpf;
}
// pop-up dos termos: logo depois do cadastro e, enquanto não aceitar, uma vez cada vez que abrir o app
function termosModal_(){
  modal('<div class="center">'+ic('lock','xl gold')+'<h2 style="margin-top:6px">Termos de Uso e Privacidade</h2></div>'+
    '<div class="termos-resumo"><p>Para usar o app da <strong>Gordinha Confeitaria</strong>, precisamos do seu aceite:</p><ul>'+
    '<li>Usamos seu <strong>nome e WhatsApp</strong> para registrar e avisar sobre seus pedidos.</li>'+
    '<li>Seu <strong>endereço</strong> só é usado para a entrega.</li>'+
    '<li>O <strong>CPF é opcional</strong> e serve só para a nota fiscal. Fica guardado com criptografia.</li>'+
    '<li>Não vendemos nem compartilhamos seus dados. Você pode pedir para apagar a qualquer momento.</li></ul>'+
    '<a class="linkbtn" href="termos.html" target="_blank" rel="noopener">'+ic('receipt')+' Ler os termos completos</a></div>'+
    '<div class="sticky-cta"><button class="btn btn-primary btn-block" data-action="termos-aceitar" data-de="modal">'+ic('check')+' Eu aceito</button>'+
    '<button class="btn btn-ghost btn-block" style="margin-top:8px" data-action="termos-depois">Agora não</button></div>',true);
}
function talvezPedirTermos_(forcar){
  if(!CLOUD || !estaLogado() || UI.me.termos || APP_MODE==='admin') return;
  try{ if(!forcar && sessionStorage.getItem('gordinha_termos_vistos')) return; sessionStorage.setItem('gordinha_termos_vistos','1'); }catch(e){}
  setTimeout(function(){ if(!UI.me.termos && $('modal-root').hidden) termosModal_(); },400);
}
on('pular-cadastro',function(){ UI.cli.primeiroCadastro=false; UI.cli.screen='home'; render(); });
on('termos-depois',function(){ closeModal(); toast('Tudo bem! Você pode ver o cardápio. Para pedir, é só aceitar os termos.','info'); });
on('termos-aceitar',function(d){
  if(!CLOUD){ UI.me.termos=true; persistLocal(); closeModal(); render(); return; }
  garantirTokenCliente_(UI.me.tel,UI.me.nome).then(function(g){
    if(!g.ok){ toast(msgErroLoginCli_(g.erro),'err'); return null; }
    return apiCall('POST','/cliente/termos',{versao:S.termosVersao||''},true);
  }).then(function(res){
    if(!res) return;
    if(res.status===409 && res.json && res.json.termosAtual){ S.termosVersao=res.json.termosAtual; H['termos-aceitar'](d); return; }   // o app estava com a versão velha
    if(res.status!==200 || !res.json){ toast(res.status===0?'Sem conexão. Tente de novo.':'Não consegui salvar agora. Tente de novo.','err'); return; }
    contaDoServidor_(res.json.cliente); UI.me.termos=true; persistLocal();
    var doModal=d && d.de==='modal'; closeModal();
    toast('Obrigado! Termos aceitos.','ok');
    if(doModal && !UI.cli.voltar){ UI.cli.screen='perfil'; UI.cli.primeiroCadastro=true; }   // fluxo do 1º acesso: completa endereço e CPF (pode pular)
    render();
  });
});
on('me-cpf-salvar',function(d){
  var i=$('me-cpf'), v=i?i.value:'';
  if(!cpfValido_(v)){ toast('CPF inválido. Confira os números.','err'); return; }
  if(!CLOUD){ UI.me.cpf='***.'+v.replace(/\D/g,'').slice(3,6)+'.'+v.replace(/\D/g,'').slice(6,9)+'-**'; persistLocal(); render(); return; }
  garantirTokenCliente_(UI.me.tel,UI.me.nome).then(function(g){
    if(!g.ok){ toast(msgErroLoginCli_(g.erro),'err'); return null; }
    return apiCall('PUT','/cliente',{nome:UI.me.nome||'',enderecos:UI.me.enderecos||[],cpf:v},true);
  }).then(function(res){
    if(!res) return;
    if(res.status===200 && res.json && res.json.cliente){ contaDoServidor_(res.json.cliente); UI.chk.cpfNaNota=true; persistLocal(); toast('CPF salvo','ok');
      if(d && d.volta){ UI.cli.voltar=null; UI.cli.screen=UI.cart.length?'pagamento':'home'; } render(); return; }
    var e=res.json&&res.json.error;
    toast(e==='cpf_invalido'?'CPF inválido. Confira os números.':(e==='termos_pendentes'?'Aceite os termos antes de salvar o CPF.':'Não consegui salvar agora. Tente de novo.'),'err');
  });
});
on('me-cpf-rm',function(){ confirmar('Remover CPF?','Seus próximos pedidos sairão sem CPF na nota.','Remover',function(){
  garantirTokenCliente_(UI.me.tel,UI.me.nome).then(function(g){ return g.ok ? apiCall('PUT','/cliente',{nome:UI.me.nome||'',enderecos:UI.me.enderecos||[],cpf:''},true) : null; })
    .then(function(res){ if(res && res.status===200){ contaDoServidor_(res.json.cliente); persistLocal(); toast('CPF removido','info'); render(); } else toast('Não consegui remover agora. Tente de novo.','err'); });
},true); });
on('cli-encomenda',function(){
  var msg='Olá! Vim pelo app e quero fazer uma encomenda / bolo personalizado.';
  try{ window.open(waLink(S.loja.whats,msg),'_blank'); }catch(e){}
});
on('me-endrm',function(d){ var i=+d.i; confirmar('Remover endereço?','','Remover',function(){ UI.me.enderecos.splice(i,1); saveCliente(); render(); },true); });
on('me-endadd',function(){
  modal('<h2>Novo endereço</h2>'+
    '<div class="field"><label>Bairro *</label><input id="na-bairro" placeholder="Ex.: Centro"></div>'+
    '<div class="field"><label>Rua ou Avenida *</label><input id="na-rua" placeholder="Ex.: Av. Principal"></div>'+
    '<div class="row2"><div class="field"><label>Número *</label><input id="na-num" inputmode="numeric" placeholder="123"></div>'+
    '<div class="field"><label>Complemento</label><input id="na-comp" placeholder="opcional"></div></div>'+
    '<div class="field"><label>Ponto de referência *</label><input id="na-ref" placeholder="Perto de..."></div>'+
    '<div class="sticky-cta"><button class="btn btn-primary btn-block" data-action="me-endsave">Salvar endereço</button></div>');
});
on('me-endsave',function(){
  var bairro=$('na-bairro').value.trim(), rua=$('na-rua').value.trim(), num=$('na-num').value.trim(), ref=$('na-ref').value.trim();
  if(!bairro||!rua||!num||!ref){ toast('Preencha bairro, rua, número e referência','err'); return; }
  UI.me.enderecos.unshift({bairro:bairro,rua:rua,numero:num,comp:$('na-comp').value.trim(),ref:ref,end:rua+', '+num}); saveCliente(); closeModal(); toast('Endereço salvo','ok'); render(); });

/* ============================================================================
   HANDLERS — ADMIN
   ============================================================================ */
function needAdmin(){ if(!isAdmin()){ toast('Sem permissão para esta ação','err'); return false; } return true; }
// LOGIN DO PAINEL: quem confere usuário e senha é o SERVIDOR (a senha não existe mais no app)
var _entrando=false;
on('adm-login',function(){
  var u=($('lg-user').value||'').trim().toLowerCase(), p=$('lg-pass').value;
  if(!u||!p){ toast('Digite usuário e senha','err'); return; }
  if(_entrando) return; _entrando=true; toast('Entrando...','info');
  apiCall('POST','/admin/login',{usuario:u,senha:p},false).then(function(res){
    _entrando=false;
    var r=res.json;
    if(res.status===429){ toast('Muitas tentativas erradas. Aguarde '+Math.ceil(((r&&r.esperaSeg)||900)/60)+' min e tente de novo.','err'); return; }
    if(res.status===0){ toast('Sem conexão com o servidor. Confira a internet.','err'); return; }
    if(res.status!==200 || !r || !r.token){ toast('Usuário ou senha inválidos','err'); return; }
    var acc={user:r.usuario,nome:r.nome,papel:r.papel};
    salvarSessaoAdm_(acc,r.token,r.expira);   // fica logado neste aparelho: 8 horas, renovadas enquanto o painel está aberto
    UI.adm.logged=true; UI.adm.user=acc; UI.adm.tab='visao'; UI.adm.order=null; UI.adm.mais=null;
    audit('Entrou no painel',''); render(); pedirWakeLock_(); btpAutoReconnect_();
    lastRev=null; cloudPull();   // agora sim baixa os pedidos (só com login)
  });
});
on('adm-logout',function(){ apiPost('/admin/logout',{}); _revNum=0; _snapP={}; _snapC={}; lastRev=null; UI.adm.logged=false; UI.adm.user=null; UI.adm.order=null; UI.adm.mais=null; setTimeout(limparSessaoAdm_,300); soltarWakeLock_(); S.pedidos=[]; S.clientes=[]; try{ localStorage.removeItem(LSKEY); }catch(e){} render(); });
on('adm-tab',function(d){ UI.adm.tab=d.t; UI.adm.order=null; UI.adm.mais=null; render(); scrollAdmTop(); });
on('adm-kpi',function(d){ UI.adm.tab='pedidos'; UI.adm.filter=d.f; UI.adm.filterTipo='todos'; UI.adm.filterPay='todos'; UI.adm.filterDia='hoje'; UI.adm.order=null; UI.adm.mais=null; render(); });
on('adm-filter',function(d){ UI.adm.filter=d.f; render(); });
on('adm-filter-dia',function(d){ UI.adm.filterDia=d.f; render(); });
on('adm-filter-tipo',function(d){ UI.adm.filterTipo=d.f; render(); });
on('adm-filter-pay',function(d){ UI.adm.filterPay=d.f; render(); });
on('adm-open',function(d){ UI.adm.order=d.id; render(); scrollAdmTop(); });
on('adm-back',function(){ UI.adm.order=null; render(); });
on('adm-mais',function(d){ if(!modAllowed(d.m)){ toast('Módulo exclusivo do dono','err'); return; } UI.adm.mais=d.m; render(); scrollAdmTop(); });
on('adm-mais-back',function(){ UI.adm.mais=null; render(); });
function scrollAdmTop(){ var sc=document.querySelector('.adm-scroll'); if(sc)sc.scrollTop=0; }
function addHist(o,act){ o.historico.unshift({t:nowHM(),who:UI.adm.user.nome,act:act}); }
function guard(o,st){ if(!o||st.indexOf(o.status)<0){ toast('Ação indisponível para o estado atual','err'); render(); return false; } return true; }
on('adm-solicitar-comprov',function(d){ var o=order(d.id); if(!guard(o,['em_validacao']))return; o.status='aguardando_comprovante'; o.pay.status='pendente'; addHist(o,'Pediu novo comprovante'); save(); toast('Cliente vai poder reenviar o comprovante','info'); render(); });
on('adm-recusar',function(d){ var o=order(d.id); if(!guard(o,['aguardando_aceite']))return; pedirMotivo('Recusar pedido',['Produto acabou','Fora da área de entrega','Loja fechando','Pedido duplicado'],function(m){ o.status='recusado'; o.pay.motivoRecusa=m; addHist(o,'Recusou: '+m); audit('Recusou '+o.id,o.id); save(); toast('Pedido recusado','err'); render(); }); });
on('adm-aceitar',function(d){ var o=order(d.id);
  if(!guard(o,['aguardando_aceite']))return;
  var aqui=estacaoImpressao_();
  o.status='em_preparo'; o.reimpressoes=0; if(aqui){ o.impresso=true; _jaImpressos[o.id]=1; }
  addHist(o,aqui?'Aceitou e imprimiu o cupom':'Aceitou o pedido'); render();
  // salva PRIMEIRO; só depois imprime (o window.print pode segurar a página e o aceite não ir para o servidor)
  Promise.resolve(save()).then(function(ok){
    if(ok===false){ toast('Sem conexão: o aceite pode não ter salvo. Confira e tente de novo.','err'); return; }
    if(aqui) imprimirCupom(o,false); else toast('Pedido aceito. O cupom sai na impressora do balcão.','ok');
  }); });
on('adm-reimprimir',function(d){ var o=order(d.id); if(!o)return; o.reimpressoes=(o.reimpressoes||0)+1; addHist(o,'Reimprimiu (via '+(o.reimpressoes+1)+')'); Promise.resolve(save()).then(function(){ imprimirCupom(o,true); }); });
on('adm-ver-cpf',function(d){
  var o=order(d.id); if(!o) return;
  apiCall('POST','/admin/cpf',{pedido:o.id},true).then(function(res){
    if(res.status===200 && res.json && res.json.cpf){ UI.adm._cpf={id:o.id,cpf:res.json.cpf}; render(); setTimeout(function(){ if(UI.adm._cpf&&UI.adm._cpf.id===o.id){ UI.adm._cpf=null; render(); } },60000); return; }   // some da tela em 1 min
    toast(res.status===404?'Este pedido não tem CPF.':'Não consegui buscar o CPF agora.','err');
  });
});
on('adm-pronto',function(d){ var o=order(d.id); if(!guard(o,['em_preparo']))return; o.status='pronto'; addHist(o,'Marcou como pronto'); save(); toast('Pedido pronto','ok'); render(); });
on('adm-saiu',function(d){ var o=order(d.id); if(!guard(o,['pronto']))return; if(o.tipo!=='delivery'){ toast('Retirada não sai para entrega','err'); return; } o.status='saiu'; addHist(o,'Saiu para entrega'); save(); toast('Saiu para entrega','ok'); render(); });
on('adm-concluir',function(d){ var o=order(d.id); if(!guard(o,['pronto','saiu']))return;
  if(o.pay.metodo==='cartao' && !o.pay.cartaoTipo){ pedirCartaoTipo_(o,function(){ concluir_(o); }); return; }
  concluir_(o);
});
function concluir_(o){ o.status='concluido'; o.pay.status='recebido'; addHist(o,'Concluiu o pedido'); audit('Concluiu '+o.id,o.id); save(); toast('Pedido concluído','ok'); render(); }
function pedirCartaoTipo_(o,cb){
  UI._cartaoCb=cb;
  modal('<h2 class="center">Cartão: Débito ou Crédito?</h2><p style="color:var(--text2);text-align:center;margin-top:0">Só pra separar certinho no caixa.</p>'+
    '<div class="sticky-cta"><button class="btn btn-primary btn-block btn-lg" data-action="adm-cartao-tipo" data-id="'+esc(o.id)+'" data-t="debito">'+ic('card')+' Débito</button>'+
    '<button class="btn btn-primary btn-block btn-lg" style="margin-top:8px" data-action="adm-cartao-tipo" data-id="'+esc(o.id)+'" data-t="credito">'+ic('card')+' Crédito</button></div>',true);
}
on('adm-cartao-tipo',function(d){ var o=order(d.id); if(o){ o.pay.cartaoTipo=(d.t==='credito')?'credito':'debito'; } closeModal(); var cb=UI._cartaoCb; UI._cartaoCb=null; if(cb) cb(); });

/* ===== EDITAR PEDIDO (dono): tipo entrega/retirada + itens + forma de pagamento -> recalcula (o caixa soma certo) ===== */
function edicaoCalc_(e){ var sub=(e.itens||[]).reduce(function(a,i){return a+i.preco*i.qty;},0); var taxa=e.tipo==='delivery'?(e.taxa!=null&&e.tipo==='delivery'&&order(e.id)&&order(e.id).tipo==='delivery'?Number(e.taxa)||0:chkTaxaDe_(e.bairro)):0; var desc=Math.min(e.desconto||0,sub); return {sub:sub,taxa:taxa,desc:desc,total:Math.max(0,sub-desc+taxa)}; }
function edicaoHTML(){
  var e=UI.adm._edit; if(!e) return '';
  var cc=edicaoCalc_(e);
  var h='<h2>Editar pedido '+esc(e.id)+'</h2>';
  h+='<div class="grp"><div class="grp-head"><strong>Tipo</strong></div><div class="row2">'+
     '<button class="btn '+(e.tipo==='delivery'?'btn-primary':'btn-ghost')+'" data-action="ed-tipo" data-t="delivery">'+ic('delivery')+' Entrega</button>'+
     '<button class="btn '+(e.tipo!=='delivery'?'btn-primary':'btn-ghost')+'" data-action="ed-tipo" data-t="retirada">Retirada</button></div></div>';
  h+='<div class="grp"><div class="grp-head"><strong>Itens</strong></div>'+((e.itens&&e.itens.length)?e.itens.map(function(i,ix){
    return '<div class="adrow"><div class="adrow-b"><div class="ad-n">'+esc(i.nome)+(i.varNome?' · '+esc(i.varNome):'')+'</div><div class="ad-p">'+money(i.preco*i.qty)+'</div></div>'+
      '<div class="pd-qtyctl"><button class="qtybtn sm" data-action="ed-qty" data-i="'+ix+'" data-d="-1" aria-label="Menos">'+ic('minus')+'</button><span>'+i.qty+'</span><button class="qtybtn sm" data-action="ed-qty" data-i="'+ix+'" data-d="1" aria-label="Mais">'+ic('plus')+'</button><button class="qtybtn sm" data-action="ed-rm" data-i="'+ix+'" aria-label="Remover">'+ic('trash')+'</button></div></div>';
  }).join('') : '<div class="muted small2">Sem itens.</div>')+'</div>';
  var pm=e.pay.metodo, ct=e.pay.cartaoTipo||'';
  function pb(k,lb){ var on=(k==='debito'||k==='credito')?(pm==='cartao'&&ct===k):(pm===k&&k!=='cartao'); return '<button class="btn btn-sm '+(on?'btn-primary':'btn-ghost')+'" data-action="ed-pay" data-m="'+k+'">'+lb+'</button>'; }
  h+='<div class="grp"><div class="grp-head"><strong>Pagamento</strong></div><div style="display:flex;gap:8px;flex-wrap:wrap">'+pb('pix','Pix maquininha')+pb('dinheiro','Dinheiro')+pb('debito','Cartão Débito')+pb('credito','Cartão Crédito')+'</div></div>';
  h+='<div class="card"><div class="dp-line"><span>Subtotal</span><span>'+money(cc.sub)+'</span></div>'+
     (cc.desc>0?'<div class="dp-line"><span>Desconto</span><span>- '+money(cc.desc)+'</span></div>':'')+
     '<div class="dp-line"><span>Taxa de entrega</span><span>'+money(cc.taxa)+'</span></div>'+
     '<div class="dp-line big"><strong>Total</strong><strong class="gold">'+money(cc.total)+'</strong></div></div>';
  h+='<div class="sticky-cta"><button class="btn btn-primary btn-block btn-lg" data-action="ed-salvar">Salvar alterações</button><button class="btn btn-ghost btn-block" style="margin-top:8px" data-action="close-modal">Cancelar</button></div>';
  return h;
}
function patchEdit_(){ var m=document.querySelector('#modal-root .modal'); if(!m)return; m.innerHTML='<div class="modal-grip"></div><button class="modal-x" data-action="close-modal" aria-label="Fechar">'+ic('x')+'</button>'+edicaoHTML(); }
on('adm-editar',function(d){ if(!isAdmin()){ toast('Só o dono edita o pedido','err'); return; } var o=order(d.id); if(!o)return; UI.adm._edit=JSON.parse(JSON.stringify(o)); if(!UI.adm._edit.pay)UI.adm._edit.pay={metodo:'dinheiro',label:'Dinheiro no local'}; modal(edicaoHTML()); });
on('ed-tipo',function(d){ if(!UI.adm._edit)return; UI.adm._edit.tipo=(d.t==='delivery')?'delivery':'retirada'; patchEdit_(); });
on('ed-qty',function(d){ var e=UI.adm._edit; if(!e)return; var i=e.itens[+d.i]; if(!i)return; i.qty=Math.max(1,(i.qty||1)+(+d.d)); patchEdit_(); });
on('ed-rm',function(d){ var e=UI.adm._edit; if(!e)return; e.itens.splice(+d.i,1); patchEdit_(); });
on('ed-pay',function(d){ var e=UI.adm._edit; if(!e)return; var m=d.m; if(m==='debito'||m==='credito'){ e.pay.metodo='cartao'; e.pay.cartaoTipo=m; } else { e.pay.metodo=m; e.pay.cartaoTipo=''; } patchEdit_(); });
on('ed-salvar',function(){
  var e=UI.adm._edit; if(!e)return; var o=order(e.id); if(!o){ closeModal(); return; }
  var cc=edicaoCalc_(e);
  var payMap={pix:'Pix na maquininha na hora da entrega',dinheiro:'Dinheiro',cartao:'Cartão na maquininha'};
  o.itens=e.itens; o.tipo=e.tipo; o.subtotal=cc.sub; o.taxa=cc.taxa; o.desconto=cc.desc; o.total=cc.total;
  o.pay.metodo=e.pay.metodo; o.pay.cartaoTipo=e.pay.cartaoTipo||''; o.pay.label=payMap[e.pay.metodo]||o.pay.label;
  addHist(o,'Dono editou o pedido (total '+money(cc.total)+')'); audit('Editou pedido '+o.id,o.id); save(); closeModal(); toast('Pedido atualizado','ok'); render();
});
on('adm-cancelar-admin',function(d){ if(!needAdmin())return; var o=order(d.id); if(!guard(o,['em_preparo','pronto']))return; pedirMotivo('Cancelar pedido (dono)',['Cliente desistiu','Sem insumo','Erro no pedido','Fora de área'],function(m){ o.status='cancelado'; o.pay.motivoRecusa=m; addHist(o,'Dono cancelou: '+m); audit('Cancelou '+o.id,o.id); save(); toast('Pedido cancelado','info'); render(); }); });
function pedirMotivo(titulo,ops,cb){
  modal('<h2>'+esc(titulo)+'</h2><p style="color:var(--text2)">Escolha ou escreva o motivo (vai para o cliente).</p>'+
    ops.map(function(o){return '<div class="bigopt" data-mot="'+esc(o)+'"><div class="bo-ic">'+ic('dot')+'</div><div class="bo-t">'+esc(o)+'</div></div>';}).join('')+
    '<div class="field"><label>Outro motivo</label><input id="mot-outro" placeholder="Escreva..."></div>'+
    '<div class="sticky-cta"><button class="btn btn-red btn-block" id="mot-ok">Confirmar</button></div>',true);
  var sel='', root=$('modal-root');
  root.querySelectorAll('[data-mot]').forEach(function(el){ el.onclick=function(){ sel=el.getAttribute('data-mot'); root.querySelectorAll('[data-mot]').forEach(function(x){x.classList.remove('sel');}); el.classList.add('sel'); }; });
  $('mot-ok').onclick=function(){ var m=($('mot-outro').value||'').trim()||sel; if(!m){ toast('Escolha um motivo','err'); return; } closeModal(); cb(m); };
}
/* cardápio */
on('adm-novo-produto',function(){ if(!needAdmin())return; openProdForm(null); });
on('adm-edit-produto',function(d){ if(!needAdmin())return; openProdForm(prod(d.id)); });
on('adm-toggle-disp',function(d){
  var p=prod(d.id); if(!p){ toast('Produto não encontrado','err'); return; }
  if(p.disp!=='disponivel' && esgotadoPorEstoque(p)){ pedirQtd_(p); return; }   // v8: acabou a quantidade -> pergunta quantas tem agora
  p.disp=(p.disp==='disponivel')?'esgotado':'disponivel';
  var novo=p.disp, nome=p.nome;
  render();                                                   // feedback IMEDIATO na tela (antes de qualquer coisa que possa falhar)
  toast(nome+' · '+(novo==='disponivel'?'disponível':'esgotado'),'info');
  audit((novo==='esgotado'?'Esgotou ':'Reativou ')+nome,'');  // auditoria é best-effort, não derruba a ação
  Promise.resolve(saveCfg()).then(function(ok){
    if(ok===false) toast('Sem conexão: a mudança NÃO foi salva. Tente de novo.','err');
    render();                                                 // re-render ao confirmar (estado real)
  });
});
function chavesQtd_(p){   // tudo que tem quantidade neste produto: total, cada sabor, preço base, cada opção
  var ks=[];
  if(temEstoque(p)) ks.push({k:'p',nome:'Total do produto',q:estoqueDe(p)});
  (p.sabores||[]).forEach(function(s){ if(qtdSab(p,s)!=null) ks.push({k:'s:'+s,nome:'Sabor '+s,q:qtdSab(p,s)}); });
  if(ctlQ(p.estoqueBase)) ks.push({k:'b',nome:(p.nomeBase||p.nome),q:nQ(p.estoqueBase)});
  (p.variacoes||[]).forEach(function(v){ if(v && ctlQ(v.estoque)) ks.push({k:'v:'+v.nome,nome:v.nome,q:nQ(v.estoque)}); });
  return ks;
}
function setQtd_(p,k,n){
  if(k==='p'){ if(n==null) delete p.estoque; else p.estoque=n; }
  else if(k==='b'){ if(n==null) delete p.estoqueBase; else p.estoqueBase=n; }
  else if(k.indexOf('s:')===0){ p.estoqueSab=Object.assign({},p.estoqueSab); if(n==null) delete p.estoqueSab[k.slice(2)]; else p.estoqueSab[k.slice(2)]=n; }
  else if(k.indexOf('v:')===0){ (p.variacoes||[]).forEach(function(v){ if(v&&v.nome===k.slice(2)){ if(n==null) delete v.estoque; else v.estoque=n; } }); }
}
function qtdsOpcoesHTML_(p){
  var ks=chavesQtd_(p).filter(function(x){ return x.k!=='p'; }); if(!ks.length) return '';
  return '<div class="pa-qtds">'+ks.map(function(x){ return '<span class="qchip'+(x.q<=0?' zero':'')+'">'+esc(x.nome.replace(/^Sabor /,''))+': '+(x.q>0?x.q:'acabou')+'</span>'; }).join('')+'</div>';
}
function pedirQtd_(p){
  UI.adm._qtdId=p.id; var ks=chavesQtd_(p); UI.adm._qtdKs=ks;
  modal('<h2>Quantas unidades tem agora?</h2><p class="muted">'+esc(p.nome)+' esgotou porque a quantidade chegou a 0. Informe quanto há agora para voltar a vender (em branco: sem limite).</p>'+
    ks.map(function(x,i){ return '<div class="field"><label>'+esc(x.nome)+'</label><input id="q-novo-'+i+'" inputmode="numeric" placeholder="Sem limite" value="'+(x.q>0?x.q:'')+'"></div>'; }).join('')+
    '<div class="sticky-cta"><button class="btn btn-primary btn-block" data-action="adm-qtd-ok">Voltar a vender</button>'+
    '<button class="btn btn-ghost btn-block" style="margin-top:8px" data-action="adm-qtd-sem">Vender sem limite de quantidade</button></div>');
}
function salvarQtd_(p, vals){   // vals: {k: n|null}; null em tudo = sem limite
  Object.keys(vals).forEach(function(k){ setQtd_(p,k,vals[k]); });
  p.estoqueSet=uid('e'); var acabou=esgotadoPorEstoque(p); p.disp=acabou?'esgotado':'disponivel'; if(!acabou) delete p.esgAuto;
  closeModal(); render(); toast(p.nome+' · '+(acabou?'continua esgotado':'disponível de novo'),'info');
  audit('Quantidade de '+p.nome+' atualizada','');
  Promise.resolve(saveCfg()).then(function(ok){ if(ok===false) toast('Sem conexão: a mudança NÃO foi salva. Tente de novo.','err'); render(); });
}
on('adm-qtd-ok',function(){ var p=prod(UI.adm._qtdId); if(!p) return; var ks=UI.adm._qtdKs||[], vals={}, algum=false;
  for(var i=0;i<ks.length;i++){ var v=String(($('q-novo-'+i)||{}).value||'').trim();
    if(v!=='' && !/^\d{1,5}$/.test(v)){ toast('Use só números em '+ks[i].nome,'err'); return; }
    vals[ks[i].k]=(v===''?null:+v); if(v===''||+v>0) algum=true; }
  if(!algum){ toast('Informe pelo menos uma quantidade maior que 0','err'); return; }
  salvarQtd_(p, vals); });
on('adm-qtd-sem',function(){ var p=prod(UI.adm._qtdId); if(!p) return; var vals={}; chavesQtd_(p).forEach(function(x){ vals[x.k]=null; }); salvarQtd_(p, vals); });
function openProdForm(p){
  UI.adm._pedit = p ? JSON.parse(JSON.stringify(p)) : {nome:'',desc:'',preco:'',cat:(S.categorias[0]||{}).id,hue:330,disp:'disponivel',foto:null,ordem:S.produtos.length,variacoes:[],grupos:[],sabores:[]};
  if(!UI.adm._pedit.variacoes) UI.adm._pedit.variacoes=[];
  if(!UI.adm._pedit.grupos) UI.adm._pedit.grupos=[];
  UI.adm._pedit._id = p?p.id:null;
  UI.adm._pedit._sab = (UI.adm._pedit.sabores||[]).map(function(s){ var q=qtdSab(UI.adm._pedit,s); return {nome:s, q:(q==null?'':String(q))}; });
  modal(prodFormHTML());
}
function captureProdForm(){
  var e=UI.adm._pedit; if(!e) return;
  if($('pf-nome'))e.nome=$('pf-nome').value; if($('pf-desc'))e.desc=$('pf-desc').value;
  if($('pf-preco'))e.preco=$('pf-preco').value; if($('pf-cat'))e.cat=$('pf-cat').value; if($('pf-nbase'))e.nomeBase=$('pf-nbase').value.trim();
  if($('pf-disp'))e.disp=$('pf-disp').value; if($('pf-ordem'))e.ordem=parseInt($('pf-ordem').value,10)||0;
  if($('pf-estoque'))e._qtdTxt=$('pf-estoque').value.trim();
  (e._sab||[]).forEach(function(r,i){ if($('pf-sab-n-'+i)) r.nome=$('pf-sab-n-'+i).value; if($('pf-sab-q-'+i)) r.q=$('pf-sab-q-'+i).value.trim(); });
  if($('pf-qbase')) e._qBase=$('pf-qbase').value.trim();
  (e.variacoes||[]).forEach(function(v,i){ var el=$('pf-var-q-'+i); if(v && el) v._q=el.value.trim(); });   // v17: quantidade de cada tamanho (fica no objeto, acompanha se um tamanho for removido)
}
function admFormProduto(p){ openProdForm(p); return ''; }
function prodFormHTML(){
  var p=UI.adm._pedit, novo=!p._id;
  var cats=S.categorias.map(function(c){return '<option value="'+c.id+'"'+(p.cat===c.id?' selected':'')+'>'+esc(c.nome)+'</option>';}).join('');
  /* v17 (30/12): trava por tamanho à vista. Cada tamanho (o preço base também) tem a própria quantidade na
     mesma linha, como os sabores. Antes ela ficava escondida dentro de "Editar opção" e as donas punham só o
     total do produto: o G acabava e o app continuava vendendo o G. Mesmos campos de antes, nada muda no banco. */
  var qTxt_=function(v){ return v._q!=null ? v._q : (ctlQ(v.estoque)?String(nQ(v.estoque)):''); };
  var precoBase=parseFloat(String(p.preco).replace(',','.'))||0, temVar=(p.variacoes||[]).length>0, temBase=temVar && precoBase>0;
  var qBaseTxt=p._qBase!=null ? p._qBase : (ctlQ(p.estoqueBase)?String(nQ(p.estoqueBase)):'');
  var qTotTxt=p._qtdTxt!=null ? p._qtdTxt : (temEstoque(p)?String(estoqueDe(p)):'');
  var algumTam=(temBase && qBaseTxt!=='') || (p.variacoes||[]).some(function(v){ return v && qTxt_(v)!==''; });
  var soTotal=temVar && qTotTxt!=='' && !algumTam;
  var linhaTam=function(id, nome, extra, preco, qv, acao, i){
    return '<div class="sab-row tam-row">'+
      (acao?'<button type="button" class="tam-n" data-action="'+acao+'" data-i="'+i+'" title="Toque para mudar o nome ou o preço"><span class="tam-nome">'+esc(nome)+' '+ic('edit')+'</span><span class="tam-sub">'+money(preco)+extra+'</span></button>'
           :'<div class="tam-n tam-fixo"><span class="tam-nome">'+esc(nome)+'</span><span class="tam-sub">'+money(preco)+extra+'</span></div>')+
      '<input id="'+id+'" class="sab-q'+(qv==='0'?' zero':'')+'" inputmode="numeric" placeholder="Sem limite" aria-label="Quantidade de '+esc(nome)+'" value="'+esc(qv)+'">'+
      (acao?'<button class="ci-trash sm" data-action="pf-rm-var" data-i="'+i+'" aria-label="Remover '+esc(nome)+'">'+ic('trash')+'</button>':'<span></span>')+'</div>';
  };
  var vars=(temVar?'<div class="sab-head"><span>Tamanho</span><span>Quantidade</span><span></span></div>':'')+
    (temBase?linhaTam('pf-qbase', p.nomeBase||p.nome||'Preço base', ' · preço base', precoBase, qBaseTxt, '', 0):'')+
    (p.variacoes||[]).map(function(v,i){ return linhaTam('pf-var-q-'+i, v.nome, (v.inclui&&v.inclui.length?' · inclui '+esc(v.inclui.join(', ')):''), v.preco, qTxt_(v), 'pf-edit-var', i); }).join('');
  var grupos=(p.grupos||[]).map(function(g,gi){
    var itens=(g.itens||[]).map(function(it,ii){ return '<div class="opt sel nohover"><span class="oname">'+esc(it.nome)+'</span><span class="oprice">+ '+money(it.preco)+'</span><button class="ci-trash sm" data-action="pf-rm-gitem" data-g="'+gi+'" data-i="'+ii+'" aria-label="Remover">'+ic('trash')+'</button></div>'; }).join('');
    return '<div class="soft"><div class="soft-head"><strong>'+esc(g.nome)+(g.max>0?' <span class="muted small2">(até '+g.max+')</span>':'')+'</strong><button class="ci-trash sm" data-action="pf-rm-grupo" data-g="'+gi+'" aria-label="Remover">'+ic('trash')+'</button></div>'+(itens||'<div class="muted small2 mb6">Sem itens</div>')+'<button class="btn btn-ghost btn-sm btn-block" data-action="pf-add-gitem" data-g="'+gi+'">'+ic('plus')+' Item</button></div>';
  }).join('');
  return '<h2>'+(novo?'Novo produto':'Editar produto')+'</h2>'+
    '<div class="pf-imgwrap"><img id="pf-img" src="'+esc(prodImg(p))+'"><div class="pf-imgbtns"><button class="btn btn-outline btn-sm" data-action="pf-foto">'+ic('camera')+' '+(p.foto?'Trocar foto':'Adicionar foto')+'</button>'+(p.foto?'<button class="btn btn-red btn-sm" data-action="pf-rm-foto">'+ic('trash')+' Remover foto</button>':'')+'</div></div>'+
    '<div class="field"><label>Nome</label><input id="pf-nome" value="'+esc(p.nome)+'"></div>'+
    '<div class="field"><label>Descrição</label><textarea id="pf-desc">'+esc(p.desc)+'</textarea></div>'+
    '<div class="row2"><div class="field"><label>Preço base (R$)</label><input id="pf-preco" inputmode="decimal" value="'+esc(p.preco)+'"></div>'+
    '<div class="field"><label>Categoria</label><select id="pf-cat">'+cats+'</select></div></div>'+
    '<div class="qtd-card"><div class="qtd-ic">'+ic('box')+'</div><div class="qtd-b field"><label for="pf-estoque">'+(temVar?'Total do produto (todos os tamanhos juntos)':'Quantidade disponível')+'</label>'+
      '<input id="pf-estoque" inputmode="numeric" placeholder="Sem limite" value="'+esc(qTotTxt)+'">'+
      (temVar?'<div class="muted small2">Opcional: limita a soma de todos os tamanhos. Para travar <strong>cada tamanho</strong>, preencha a quantidade dele em <strong>Tamanhos</strong>, mais abaixo. Em branco: sem limite.</div>'
             :'<div class="muted small2">Total do produto. Cada pedido desconta sozinho; chegou a 0, o produto esgota no app. Em branco: sem limite. Se usar quantidade por sabor ou tamanho (abaixo), pode deixar em branco aqui.</div>')+
      (soTotal?'<div class="qtd-aviso">Só o total está preenchido. Quando um tamanho acabar, o app continua vendendo esse tamanho. Preencha a quantidade de cada tamanho em Tamanhos, mais abaixo.</div>':'')+
      (p.esgAuto?'<div class="qtd-aviso">Esgotou sozinho quando a quantidade chegou a 0. Informe a nova quantidade para voltar a vender.</div>':'')+'</div></div>'+
    '<div class="row2"><div class="field"><label>Disponibilidade</label><select id="pf-disp">'+
      '<option value="disponivel"'+(p.disp==='disponivel'?' selected':'')+'>Disponível agora</option>'+
      '<option value="esgotado"'+(p.disp==='esgotado'?' selected':'')+'>Esgotado hoje</option>'+
      '<option value="oculto"'+(p.disp==='oculto'?' selected':'')+'>Oculto (rascunho)</option></select></div>'+
    '<div class="field"><label>Ordem</label><input id="pf-ordem" inputmode="numeric" value="'+esc(p.ordem)+'"></div></div>'+
    '<div class="field"><label>Sabores (opcional)</label><div class="muted small2 mb6">O cliente escolhe 1 sabor (mesmo preço). A quantidade de cada sabor é opcional: cada pedido desconta e, chegando a 0, só aquele sabor esgota.</div>'+
      ((p._sab||[]).length?'<div class="sab-head"><span>Sabor</span><span>Quantidade</span><span></span></div>':'')+
      (p._sab||[]).map(function(r,i){ return '<div class="sab-row"><input id="pf-sab-n-'+i+'" value="'+esc(r.nome)+'" placeholder="Ex.: Chocolate"><input id="pf-sab-q-'+i+'" class="sab-q" inputmode="numeric" placeholder="Sem limite" value="'+esc(r.q)+'"><button class="ci-trash sm" data-action="pf-rm-sab" data-i="'+i+'" aria-label="Remover sabor">'+ic('trash')+'</button></div>'; }).join('')+
      '<button class="btn btn-ghost btn-sm btn-block" data-action="pf-add-sab">'+ic('plus')+' Sabor</button></div>'+
    '<div class="field"><label>Tamanhos/opções com preço diferente (opcional)</label>'+
      (temVar?'<div class="muted small2 mb6">O cliente escolhe um destes'+(temBase?' (o primeiro é o <strong>preço base</strong> lá de cima)':' (preço base em branco: só estas opções)')+'. <strong>Quantidade de cada tamanho</strong>: cada pedido desconta e, chegando a 0, só aquele tamanho esgota no app. Em branco: sem limite. Toque no nome para mudar nome ou preço.</div>':'')+
      (temVar?vars:'<div class="muted small2 mb6">Nenhum: vale o preço base acima. Para vender em tamanhos (P, M, G) com quantidade de cada um, adicione aqui.</div>')+'<button class="btn btn-ghost btn-sm btn-block" data-action="pf-add-var">'+ic('plus')+' Tamanho/opção</button></div>'+
    (temVar?'<div class="field"><label>Nome do preço base (opcional)</label><input id="pf-nbase" value="'+esc(p.nomeBase||'')+'" placeholder="Ex.: Bolo inteiro, Fatia 200 g"><div class="muted small2">É como o preço base aparece na lista de opções do cliente. Em branco, usa o nome do produto.</div></div>':'')+
    '<div class="field"><label>Grupos de adicionais</label>'+(grupos||'<div class="muted small2 mb6">Nenhum</div>')+'<button class="btn btn-ghost btn-sm btn-block" data-action="pf-add-grupo">'+ic('plus')+' Grupo de adicionais</button></div>'+
    '<div class="sticky-cta"><button class="btn btn-primary btn-block" data-action="pf-save">'+(novo?'Publicar produto':'Salvar alterações')+'</button>'+
    (novo?'':'<div class="row2" style="margin-top:8px"><button class="btn btn-ghost" data-action="pf-dup">Duplicar</button><button class="btn btn-red" data-action="pf-arquivar">Arquivar</button></div>')+'</div>';
}
on('pf-foto',function(){ captureProdForm(); pickImage(function(u){ UI.adm._pedit.foto=u; modal(prodFormHTML()); toast('Foto adicionada','ok'); }); });
on('pf-rm-foto',function(){ captureProdForm(); UI.adm._pedit.foto=null; modal(prodFormHTML()); toast('Foto removida (usa o ícone da categoria)','info'); });
on('pf-add-var',function(){ captureProdForm(); modal('<h2>Novo tamanho/opção</h2><div class="field"><label>Nome</label><input id="v-nome" placeholder="Ex.: Fatia recheada, Pote 300ml"></div><div class="field"><label>Preço (R$)</label><input id="v-preco" inputmode="decimal" value="0"></div><div class="field"><label>Quantidade disponível (opcional)</label><input id="v-qtd" inputmode="numeric" placeholder="Sem limite"></div><input id="v-incl" type="hidden" value=""><div class="sticky-cta"><button class="btn btn-primary btn-block" data-action="pf-add-var-ok">Adicionar</button></div>',true); });
on('pf-add-var-ok',function(){ var n=$('v-nome').value.trim(); if(!n){ toast('Informe o nome','err'); return; } var incl=($('v-incl').value||'').split(',').map(function(s){return s.trim();}).filter(Boolean); var qv=String(($('v-qtd')||{}).value||'').trim(); if(qv!=='' && !/^\d{1,5}$/.test(qv)){ toast('Quantidade: use só números','err'); return; } var nv={nome:n,preco:parseFloat(String($('v-preco').value).replace(',','.'))||0,inclui:incl}; if(qv!=='') nv.estoque=+qv; UI.adm._pedit.variacoes.push(nv); modal(prodFormHTML()); });
on('pf-rm-var',function(d){ captureProdForm(); UI.adm._pedit.variacoes.splice(+d.i,1); modal(prodFormHTML()); });
on('pf-edit-var',function(d){ captureProdForm(); var v=UI.adm._pedit.variacoes[+d.i]; if(!v) return; UI.adm._pedit._vi=+d.i;
  modal('<h2>Editar opção</h2><div class="field"><label>Nome</label><input id="v-nome" value="'+esc(v.nome)+'"></div><div class="field"><label>Preço (R$)</label><input id="v-preco" inputmode="decimal" value="'+esc(v.preco)+'"></div><div class="field"><label>Quantidade disponível (opcional)</label><input id="v-qtd" inputmode="numeric" placeholder="Sem limite" value="'+esc(v._q!=null?v._q:(ctlQ(v.estoque)?nQ(v.estoque):''))+'"></div><div class="sticky-cta"><button class="btn btn-primary btn-block" data-action="pf-edit-var-ok">Salvar opção</button><button class="btn btn-ghost btn-block" style="margin-top:8px" data-action="pf-voltar">Voltar</button></div>',true); });
on('pf-edit-var-ok',function(){ var e=UI.adm._pedit, v=e&&e.variacoes[e._vi]; if(!v) return; var n=$('v-nome').value.trim(); if(!n){ toast('Informe o nome','err'); return; }
  var qv=String(($('v-qtd')||{}).value||'').trim(); if(qv!=='' && !/^\d{1,5}$/.test(qv)){ toast('Quantidade: use só números','err'); return; }
  v.nome=n; v.preco=parseFloat(String($('v-preco').value).replace(',','.'))||0; if(qv==='') delete v.estoque; else v.estoque=+qv; delete v._q; modal(prodFormHTML()); });
on('pf-voltar',function(){ modal(prodFormHTML()); });
on('pf-add-sab',function(){ captureProdForm(); UI.adm._pedit._sab=(UI.adm._pedit._sab||[]).concat([{nome:'',q:''}]); modal(prodFormHTML()); setTimeout(function(){ var el=$('pf-sab-n-'+(UI.adm._pedit._sab.length-1)); if(el) el.focus(); },50); });
on('pf-rm-sab',function(d){ captureProdForm(); UI.adm._pedit._sab.splice(+d.i,1); modal(prodFormHTML()); });
on('pf-add-grupo',function(){ captureProdForm(); modal('<h2>Grupo de adicionais</h2><div class="field"><label>Nome do grupo</label><input id="g-nome" placeholder="Ex.: Adicionais, Molhos"></div><div class="field"><label>Escolha até (0 = sem limite)</label><input id="g-max" inputmode="numeric" value="0"></div><div class="sticky-cta"><button class="btn btn-primary btn-block" data-action="pf-add-grupo-ok">Criar grupo</button></div>',true); });
on('pf-add-grupo-ok',function(){ var n=$('g-nome').value.trim(); if(!n){ toast('Informe o nome','err'); return; } UI.adm._pedit.grupos.push({nome:n,max:parseInt($('g-max').value,10)||0,itens:[]}); modal(prodFormHTML()); });
on('pf-rm-grupo',function(d){ captureProdForm(); UI.adm._pedit.grupos.splice(+d.g,1); modal(prodFormHTML()); });
on('pf-add-gitem',function(d){ captureProdForm(); UI.adm._pedit._gi=+d.g; modal('<h2>Novo adicional</h2><div class="field"><label>Nome</label><input id="gi-nome" placeholder="Ex.: Bacon extra"></div><div class="field"><label>Preço (R$)</label><input id="gi-preco" inputmode="decimal" value="0"></div><div class="sticky-cta"><button class="btn btn-primary btn-block" data-action="pf-add-gitem-ok">Adicionar</button></div>',true); });
on('pf-add-gitem-ok',function(){ var gi=UI.adm._pedit._gi, g=UI.adm._pedit.grupos[gi]; if(!g)return; var n=$('gi-nome').value.trim(); if(!n){ toast('Informe o nome','err'); return; } g.itens.push({nome:n,preco:parseFloat(String($('gi-preco').value).replace(',','.'))||0}); modal(prodFormHTML()); });
on('pf-rm-gitem',function(d){ captureProdForm(); var g=UI.adm._pedit.grupos[+d.g]; if(g)g.itens.splice(+d.i,1); modal(prodFormHTML()); });
on('pf-save',function(){
  captureProdForm(); var e=UI.adm._pedit;
  if(!(e.nome||'').trim()){ toast('Informe o nome','err'); return; }
  e.preco=parseFloat(String(e.preco).replace(',','.'))||0;
  if(!(e.preco>0) && !(e.variacoes||[]).length){ toast('Informe o preço','err'); return; }
  if(!e.cat){ toast('Crie uma categoria primeiro (Cardápio → Categorias)','err'); return; }
  var qtxt=(e._qtdTxt!=null?e._qtdTxt:(temEstoque(e)?String(estoqueDe(e)):'')), qn=null;
  if(qtxt!==''){ if(!/^\d{1,5}$/.test(qtxt)){ toast('Quantidade: use só números (ou deixe em branco para sem limite)','err'); return; } qn=+qtxt; }
  var sabs=[], esab={}, vistos={};
  for(var si=0; si<(e._sab||[]).length; si++){ var r=e._sab[si], nm=String(r.nome||'').trim(), qq=String(r.q||'').trim();
    if(!nm){ if(qq!==''){ toast('Falta o nome de um sabor','err'); return; } continue; }
    if(vistos[nm.toLowerCase()]){ toast('Sabor repetido: '+nm,'err'); return; } vistos[nm.toLowerCase()]=1;
    if(qq!=='' && !/^\d{1,5}$/.test(qq)){ toast('Quantidade do sabor '+nm+': use só números','err'); return; }
    sabs.push(nm); if(qq!=='') esab[nm]=+qq; }
  e.sabores=sabs; if(Object.keys(esab).length) e.estoqueSab=esab; else delete e.estoqueSab;
  var qb=(e._qBase!=null?e._qBase:(ctlQ(e.estoqueBase)?String(nQ(e.estoqueBase)):''));
  if(qb!=='' && !/^\d{1,5}$/.test(qb)){ toast('Quantidade do preço base: use só números','err'); return; }
  if(qb!=='' && (e.variacoes||[]).length && e.preco>0) e.estoqueBase=+qb; else delete e.estoqueBase;
  for(var vi=0; vi<(e.variacoes||[]).length; vi++){ var vv=e.variacoes[vi]; if(!vv || vv._q==null) continue; var vq=String(vv._q).trim();   // v17: quantidade de cada tamanho
    if(vq!=='' && !/^\d{1,5}$/.test(vq)){ toast('Quantidade de '+vv.nome+': use só números (ou deixe em branco para sem limite)','err'); return; } }
  (e.variacoes||[]).forEach(function(vv){ if(!vv || vv._q==null) return; var vq=String(vv._q).trim(); if(vq==='') delete vv.estoque; else vv.estoque=+vq; delete vv._q; });
  if(qn==null) delete e.estoque; else e.estoque=qn;
  var snapQ=function(o){ return o?JSON.stringify({p:nQ(o.estoque), s:(o.sabores||[]).map(function(x){ return [x,qtdSab(o,x)]; }), b:nQ(o.estoqueBase), v:(o.variacoes||[]).map(function(v){ return [v.nome,nQ(v.estoque)]; })}):''; };
  var orig=e._id?prod(e._id):null, mudouQtd=orig ? (snapQ(orig)!==snapQ(e)) : (qn!=null || temQtdOpcoes(e));
  if(!mudouQtd && esgotadoPorEstoque(e) && e.disp==='disponivel'){ toast('As quantidades estão em 0. Informe quantas unidades há (ou apague os números para vender sem limite).','err'); return; }
  if(mudouQtd){ e.estoqueSet=uid('e'); if(orig && orig.esgAuto && e.disp==='esgotado' && !esgotadoPorEstoque(e)) e.disp='disponivel'; }
  delete e._qtdTxt; delete e._qBase;
  if(e._id){ var p=prod(e._id); ['nome','desc','preco','nomeBase','cat','disp','foto','ordem','variacoes','grupos','sabores'].forEach(function(k){p[k]=e[k];}); if(mudouQtd){ ['estoque','estoqueSab','estoqueBase','estoqueSet'].forEach(function(k){ if(e[k]===undefined) delete p[k]; else p[k]=e[k]; }); } }
  else { S.produtos.push({id:uid('p'),nome:e.nome,desc:e.desc,preco:e.preco,nomeBase:e.nomeBase||'',cat:e.cat,disp:e.disp,foto:e.foto,hue:330,ordem:e.ordem||S.produtos.length,variacoes:e.variacoes||[],grupos:e.grupos||[],sabores:e.sabores||[],estoque:e.estoque,estoqueSab:e.estoqueSab,estoqueBase:e.estoqueBase,estoqueSet:e.estoqueSet}); }
  toast('Salvando...','info');
  Promise.resolve(saveCfg()).then(function(ok){ if(ok===false){ toast('NÃO salvou: confira a internet e tente de novo','err'); return; } UI.adm._pedit=null; closeModal(); toast('Produto salvo','ok'); render(); });
});
on('pf-dup',function(){ var e=UI.adm._pedit; if(!e._id)return; var p=prod(e._id); var c=JSON.parse(JSON.stringify(p)); c.id=uid('p'); c.nome=p.nome+' (cópia)'; S.produtos.push(c); saveCfg(); closeModal(); toast('Produto duplicado','ok'); render(); });
on('pf-arquivar',function(){ var e=UI.adm._pedit; if(!e._id)return; var p=prod(e._id); confirmar('Arquivar produto?','"'+p.nome+'" some do cardápio (histórico é preservado).','Arquivar',function(){ p.disp='oculto'; audit('Arquivou '+p.nome,''); saveCfg(); closeModal(); toast('Produto arquivado','info'); render(); },true); });
/* promoções */
on('adm-promo-novo',function(){ if(!needAdmin())return; openPromoForm_(null); });
on('adm-promo-edit',function(d){ if(!needAdmin())return; var p=promo(d.id); if(p) openPromoForm_(p); });
on('pr-foto',function(){ capturePromoForm_(); pickImage(function(u){ UI.adm._pr.foto=u; modal(promoForm()); toast('Foto adicionada','ok'); }); });
on('pr-rm-foto',function(){ capturePromoForm_(); UI.adm._pr.foto=null; modal(promoForm()); });
on('pr-add-prod',function(){ capturePromoForm_(); var id=$('pr-prod').value, p=prod(id); if(!p){ toast('Escolha o produto','err'); return; }
  var q=Math.max(1,Math.min(99,parseInt($('pr-q').value,10)||1)); UI.adm._pr.itens.push({prodId:p.id,nome:p.nome,qty:q}); modal(promoForm()); });
on('pr-add-livre',function(){ capturePromoForm_(); var n=($('pr-livre').value||'').trim(); if(!n){ toast('Digite o item','err'); return; }
  UI.adm._pr.itens.push({prodId:'',nome:n.slice(0,80),qty:1}); modal(promoForm()); });
on('pr-rm-item',function(d){ capturePromoForm_(); UI.adm._pr.itens.splice(+d.i,1); modal(promoForm()); });
on('adm-promo-save',function(){
  if(!needAdmin()) return; capturePromoForm_(); var e=UI.adm._pr;
  var t=(e.titulo||'').trim(); if(!t){ toast('Informe o título','err'); return; }
  var preco=r2(parseFloat(String(e.preco).replace(',','.'))||0); if(!(preco>0)){ toast('Informe o preço da promoção','err'); return; }
  if(!e.itens.length && !(e.desc||'').trim()){ toast('Adicione os itens da promoção','err'); return; }
  var de=r2(parseFloat(String(e.precoDe||'').replace(',','.'))||0);
  var dados={titulo:t,desc:(e.desc||'').trim(),preco:preco,precoDe:de>0?de:'',itens:e.itens,foto:e.foto||null};
  if(e.id){ var p=promo(e.id); if(p) Object.assign(p,dados); }
  else { S.promos.push(Object.assign({id:uid('promo'),ativo:true},dados)); }
  audit('Salvou promoção '+t,''); toast('Salvando...','info');
  Promise.resolve(saveCfg()).then(function(ok){ if(ok===false){ toast('NÃO salvou: confira a internet e tente de novo','err'); return; } UI.adm._pr=null; closeModal(); render(); toast('Promoção salva','ok'); });
});
on('adm-promo-toggle',function(d){ var p=(S.promos||[]).filter(function(x){return x.id===d.id;})[0]; if(p){ p.ativo=!p.ativo; saveCfg(); render(); } });
on('adm-promo-rm',function(d){ if(!needAdmin()) return; var p=promo(d.id); confirmar('Excluir promoção?',(p?'"'+p.titulo+'" ':'')+'some do painel e do app do cliente.','Excluir',function(){ S.promos=S.promos.filter(function(x){return x.id!==d.id;}); saveCfg(); closeModal(); render(); toast('Promoção removida','info'); },true); });
/* categorias */
on('cat-add',function(){ if(!needAdmin())return; modal('<h2>Nova categoria</h2><div class="field"><label>Nome</label><input id="ct-nome" placeholder="Ex.: Promoções"></div><div class="sticky-cta"><button class="btn btn-primary btn-block" data-action="cat-add-ok">Criar</button></div>',true); });
on('cat-add-ok',function(){ var n=$('ct-nome').value.trim(); if(!n){ toast('Informe o nome','err'); return; } S.categorias.push({id:uid('cat'),nome:n,ordem:S.categorias.length+1,oculta:false}); saveCfg(); closeModal(); render(); toast('Categoria criada','ok'); });
on('cat-ren',function(d){ if(!needAdmin())return; var c=cat(d.id); modal('<h2>Renomear categoria</h2><div class="field"><label>Nome</label><input id="ct-nome" value="'+esc(c.nome)+'"></div><div class="sticky-cta"><button class="btn btn-primary btn-block" data-action="cat-ren-ok" data-id="'+d.id+'">Salvar</button></div>',true); });
on('cat-ren-ok',function(d){ var c=cat(d.id); var n=$('ct-nome').value.trim(); if(!n){ toast('Informe o nome','err'); return; } c.nome=n; saveCfg(); closeModal(); render(); toast('Categoria renomeada','ok'); });
on('cat-up',function(d){ moveCat(d.id,-1); });
on('cat-down',function(d){ moveCat(d.id,1); });
function moveCat(id,dir){ var cs=catsOrd(); var i=cs.findIndex(function(c){return c.id===id;}); var j=i+dir; if(j<0||j>=cs.length)return; var t=cs[i].ordem; cs[i].ordem=cs[j].ordem; cs[j].ordem=t; saveCfg(); render(); }
on('cat-oculta',function(d){ var c=cat(d.id); c.oculta=!c.oculta; saveCfg(); render(); });
/* entregas/horários/pagamentos */
on('adm-save-entregas',function(){ if(!needAdmin())return;
  var ini=$('ent-ini').value, fim=$('ent-fim').value;
  if(!ini||!fim||hm(ini)>=hm(fim)){ toast('Confira o horário das entregas (início antes do fim)','err'); return; }
  var dias=[].map.call(document.querySelectorAll('#ent-dias .chip.on'),function(x){ return +x.getAttribute('data-d'); }).sort();
  if(!dias.length){ toast('Marque pelo menos um dia de entrega (para parar as entregas, use "Pausar entregas")','err'); return; }
  S.loja.janelaEntrega=[ini,fim]; S.loja.diasEntrega=dias;
  S.loja.taxaEntrega=parseFloat(String($('ent-taxa').value).replace(',','.'))||0; S.loja.prazoEntrega=$('ent-prazo').value;
  S.bairros=lerBairrosForm_(); _srvLoja=null;
  saveCfg().then(function(ok){ toast(ok===false?'NÃO salvou: confira a internet':'Entregas salvas', ok===false?'err':'ok'); render(); }); });
on('adm-bairro-add',function(){ if(!needAdmin())return; var atuais=$('bx-n0')?lerBairrosForm_():(S.bairros||[]); atuais.push({nome:'',taxa:null,min:0}); S.bairros=atuais; render(); var i=$('bx-n'+(atuais.length-1)); if(i) i.focus(); });
on('adm-bairro-rm',function(d){ if(!needAdmin())return; var atuais=lerBairrosForm_(); var nomes=[]; for(var i=0;;i++){ var n=$('bx-n'+i); if(!n) break; nomes.push(n.value.trim()); } var alvo=nomes[+d.i]; S.bairros=atuais.filter(function(b){ return b.nome!==alvo; }); render(); });
on('adm-toggle-entregas',function(){ if(!needAdmin())return; S.loja.entregaPausada=!S.loja.entregaPausada; _srvLoja=null; toast(S.loja.entregaPausada?'Entregas pausadas: os clientes só podem retirar':'Entregas reabertas', S.loja.entregaPausada?'info':'ok'); saveCfg().then(function(){ render(); }); render(); });
on('adm-ent-dia',function(d,t){ t.classList.toggle('on'); });   // só marca na tela; grava no "Salvar entregas" (não apaga o que foi digitado)
on('adm-toggle-retirada',function(){ S.loja.retirada=(S.loja.retirada===false); render(); });
on('adm-toggle-pausa',function(){ if(!needAdmin())return; S.loja.pausado=!pausaVale(S.loja); delete S.loja.pausaAte; _srvLoja=null; saveCfg().then(function(){ render(); }); toast(S.loja.pausado?'Loja pausada até o fim deste turno (volta sozinha)':'Loja reaberta: seguindo o horário automático', S.loja.pausado?'info':'ok'); render(); });
function _janelasAtuais(){ var js=(S.loja.janelas&&S.loja.janelas.length)?S.loja.janelas:DEFAULT_JANELAS; return js.map(function(w){return [w[0],w[1]];}); }
function guardaDiasLoja_(){ var dl=[].map.call(document.querySelectorAll('#loja-dias .chip.on'),function(x){ return +x.getAttribute('data-d'); }).sort(); if(dl.length) S.loja.diasLoja=dl; }   // não perde os dias marcados ao adicionar/remover janela
on('adm-jan-add',function(){ if(!needAdmin())return; guardaDiasLoja_(); var js=_janelasAtuais(); js.push(['18:00','23:00']); S.loja.janelas=js; render(); });
on('adm-jan-rm',function(d){ if(!needAdmin())return; guardaDiasLoja_(); var js=_janelasAtuais(); js.splice(+d.i,1); S.loja.janelas=js; render(); });
on('adm-save-horarios',function(){ if(!needAdmin())return; var js=[]; for(var i=0;;i++){ var a=$('jr-a'+i), b=$('jr-b'+i); if(!a||!b) break; if(a.value&&b.value) js.push([a.value,b.value]); } if(!js.length){ toast('Adicione pelo menos uma janela de horário','err'); return; }
  var dl=[].map.call(document.querySelectorAll('#loja-dias .chip.on'),function(x){ return +x.getAttribute('data-d'); }).sort();
  if(!dl.length){ toast('Marque pelo menos um dia de funcionamento','err'); return; }
  S.loja.diasLoja=dl; S.loja.janelas=js; S.loja.horario=fmtJanelas(js,dl); _srvLoja=null; saveCfg(); toast('Horários salvos','ok'); render(); });
on('adm-toggle-pag',function(d){ S.loja[d.k]=(S.loja[d.k]===false); render(); });
on('adm-save-pag',function(){ if(!needAdmin())return; if(S.loja.aceitaPix===false&&S.loja.aceitaCartao===false&&S.loja.aceitaDinheiro===false){ toast('Deixe pelo menos uma forma de pagamento','err'); return; } saveCfg(); toast('Pagamentos salvos','ok'); });
on('adm-test-print',function(){ var demo={id:'#TESTE',dia:hoje(),criadoEm:nowHM(),tipo:'delivery',nome:'Cliente Teste',tel:'(94) 90000-0000',end:'Rua de Teste, 10',bairro:'Novo Horizonte',ref:'Perto da praça',itens:[{qty:2,nome:'Bolo no pote',sabor:'Ninho com morango',preco:14,adics:[],obs:''},{qty:1,nome:'Pão de queijo recheado',sabor:'Frango com catupiry',preco:9,adics:[{nome:'Catupiry extra',qty:1,preco:2}],obs:'bem quentinho'}],subtotal:37,taxa:6,total:43,pay:{label:'Dinheiro',troco:'50'},cpfNaNota:true,obs:'Interfone quebrado, ligar'}; imprimirCupom(demo,false); });
on('adm-rel-per',function(d){ UI.adm.relPer=d.p; render(); });
/* clientes */
on('cli-busca',function(d,t){ UI.adm.cliQ=t.value; var sc=document.querySelector('.adm-scroll'); var st=sc?sc.scrollTop:0; render(); sc=document.querySelector('.adm-scroll'); if(sc)sc.scrollTop=st; var inp=document.querySelector('[data-oninput="cli-busca"]'); if(inp){ var v=inp.value; inp.focus(); inp.value=''; inp.value=v; } });
on('adm-cli-filter',function(d){ UI.adm.cliFilter=d.f; render(); });
on('adm-cliente',function(d){
  var c=S.clientes.filter(function(x){return x.tel===d.tel;})[0]; if(!c)return;
  var s=clienteStats(c.tel), pedidos=S.pedidos.filter(function(p){return p.tel===c.tel;});
  modal('<h2>'+esc(c.nome)+'</h2><p class="muted mt0">'+esc(fmtTel(c.tel))+' · desde '+esc(diaBR_(c.criadoEm))+(c.bloq?' · <span class="err-txt">bloqueado</span>':'')+'</p>'+
    '<p class="muted small2" style="margin-top:-6px">Termos: '+(c.termos?'aceitos em '+esc(diaBR_(c.termosEm)):'<strong>ainda não aceitou</strong>')+' · CPF: '+(c.cpf?esc(c.cpf):'não informado')+'</p>'+
    '<div class="kpi-grid"><div class="kpi hl"><div class="k-n">'+s.concl+'</div><div class="k-l">Pedidos</div></div>'+
    '<div class="kpi"><div class="k-n sm">'+money(s.gasto)+'</div><div class="k-l">Total gasto</div></div>'+
    '<div class="kpi"><div class="k-n sm">'+money(s.ticket)+'</div><div class="k-l">Ticket médio</div></div>'+
    '<div class="kpi"><div class="k-n">'+(c.enderecos.length)+'</div><div class="k-l">Endereços</div></div></div>'+
    '<div class="adm-sec-t">Últimos pedidos</div>'+(pedidos.length?pedidos.slice(0,5).map(function(p){return '<div class="dp-line"><span>'+esc(p.id)+' · '+esc(p.dia)+'</span><strong>'+money(p.total)+' · '+esc(statusCliente(p).lbl)+'</strong></div>';}).join(''):'<div class="empty">Sem pedidos.</div>')+
    '<a class="btn btn-outline btn-block" style="margin-top:12px;text-decoration:none" href="https://wa.me/55'+c.tel.replace(/\D/g,'')+'" target="_blank" rel="noopener">'+ic('chat')+' WhatsApp</a>'+
    (isAdmin()?'<button class="btn '+(c.bloq?'btn-ghost':'btn-red')+' btn-block" style="margin-top:8px" data-action="adm-cli-bloq" data-tel="'+esc(c.tel)+'">'+(c.bloq?'Desbloquear cliente':'Bloquear novos pedidos')+'</button>':''),true);
});
on('adm-cli-bloq',function(d){ if(!needAdmin())return; var c=S.clientes.filter(function(x){return x.tel===d.tel;})[0]; if(!c)return;
  if(c.bloq){ c.bloq=false; audit('Desbloqueou cliente '+c.nome,''); save(); closeModal(); render(); toast('Cliente desbloqueado','ok'); }
  else pedirMotivo('Bloquear cliente',['Golpe/comprovante falso','Trote recorrente','Comportamento abusivo'],function(m){ c.bloq=true; c.obsInterna=m; audit('Bloqueou cliente '+c.nome+': '+m,''); save(); closeModal(); render(); toast('Cliente bloqueado','info'); }); });
/* marca */
on('adm-trocar-logo',function(){ pickImage(function(u){ var im=$('mk-logo'); if(im)im.src=u; toast('Logo atualizada (visual)','ok'); }); });
on('adm-save-marca',function(){ if(!needAdmin())return; S.loja.nome=$('mk-nome').value; S.loja.banner=$('mk-banner').value; S.loja.endereco=$('mk-end').value; S.loja.whats=$('mk-whats').value; S.loja.instagram=$('mk-insta').value; saveCfg(); toast('Marca salva','ok'); });

/* ============================================================================
   UPLOAD DE IMAGEM
   ============================================================================ */
function pickImage(cb){
  var inp=$('filepick'); inp.value='';
  inp.onchange=function(){ var f=inp.files[0]; if(!f) return;
    var r=new FileReader();
    r.onload=function(ev){ var img=new Image();
      img.onload=function(){ var max=640,w=img.width,h=img.height;
        if(w>h&&w>max){ h=h*max/w; w=max; } else if(h>max){ w=w*max/h; h=max; }
        var cv=$('imgcanvas'); cv.width=w; cv.height=h; cv.getContext('2d').drawImage(img,0,0,w,h); cb(cv.toDataURL('image/jpeg',0.62));   // v66: 640px e qualidade 0.62 (era 900px/0.75: cardápio chegou a 5,7 MB)
      };
      img.src=ev.target.result;
    };
    r.readAsDataURL(f);
  };
  inp.click();
}

/* ============================================================================
   TROCA DE APP (Cliente/Dono) + INIT
   ============================================================================ */
function initUI(){
  UI={ app:APP_MODE, cli:{screen:'home',cat:'Todos',q:''},
    chk:{modo:null,bairro:'',rua:'',numero:'',comp:'',ref:'',nome:'',whats:'',pay:null,troco:'',obs:'',cpfNaNota:true,cid:null}, cupom:null,
    cart:[], login:null, me:{nome:'',tel:'',enderecos:[],cpf:'',termos:false},
    curOrder:null, _pdId:null, pix:null,
    adm:{logged:false,user:null,tab:'visao',filter:'todos',filterTipo:'todos',filterPay:'todos',filterDia:'hoje',order:null,mais:null,relPer:'tudo',cliQ:'',cliFilter:'todos',_pedit:null} };
}
/* ---- Sessão do painel: fica salva no aparelho (30 dias ou até sair) ---- */
// A sessão é um token emitido pelo SERVIDOR depois de conferir a senha (vale 30 dias ou até sair). O servidor pode derrubá-la a qualquer hora.
function salvarSessaoAdm_(acc,token,exp){ try{ localStorage.setItem(ADMKEY, JSON.stringify({user:acc.user, nome:acc.nome, papel:acc.papel, token:token, exp:exp||(Date.now()+ADM_SESSAO_MS)})); }catch(e){} }
function limparSessaoAdm_(){ try{ localStorage.removeItem(ADMKEY); }catch(e){} }
function restaurarSessaoAdm_(){
  if(APP_MODE!=='admin' || (UI.adm&&UI.adm.logged)) return;
  var s=null; try{ s=JSON.parse(localStorage.getItem(ADMKEY)||'null'); }catch(e){}
  if(!s || !s.token || !s.user || !s.exp || Date.now()>s.exp){ if(s) limparSessaoAdm_(); return; }   // sessão antiga (sem token) ou vencida -> pede login
  UI.adm.logged=true; UI.adm.user={user:s.user,nome:s.nome||s.user,papel:s.papel||'atendente'}; UI.adm.tab='visao';
}
/* ---- Wake Lock: mantém a TELA ligada com o painel aberto (dono) pra o Android não matar a aba/impressora ---- */
var _wakeLock=null;
function pedirWakeLock_(){
  try{
    if(APP_MODE!=='admin' || !(UI.adm&&UI.adm.logged)) return;
    if(typeof navigator==='undefined' || !navigator.wakeLock || _wakeLock) return;
    navigator.wakeLock.request('screen').then(function(wl){ _wakeLock=wl; try{ wl.addEventListener('release',function(){ _wakeLock=null; }); }catch(e){} }).catch(function(){});
  }catch(e){}
}
function soltarWakeLock_(){ try{ if(_wakeLock){ _wakeLock.release(); _wakeLock=null; } }catch(e){} }
/* ---- Reconexão automática da impressora quando o navegador já a autorizou antes (best-effort, sem janela) ---- */
function btpAutoReconnect_(){ return; }
function admOnReady_(){ if(APP_MODE!=='admin') return; pedirWakeLock_(); btpAutoReconnect_(); manterSessaoAdm_(); }
function boot(){
  initUI(); seed();
  var restored=load();
  if(restored){ var maxN=0; S.pedidos.forEach(function(p){ var n=parseInt(String(p.id).replace('#',''),10); if(n>maxN)maxN=n; }); seedCounter=maxN; }
  try{ lastRev=localStorage.getItem(REVKEY); }catch(e){}
  restaurarSessaoAdm_(); restoreChk(); render(); admOnReady_();
}
/* Sincronização entre abas E apps instalados (PWA): storage + BroadcastChannel + polling + foco/visibilidade.
   O polling (a cada 1.5s) garante o sync mesmo no PWA, onde o evento 'storage' não cruza a janela. */
/* ---- nuvem (Supabase): estado compartilhado entre todos os aparelhos ---- */
/* ============================================================================
   SINCRONIZAÇÃO DO PAINEL (Gordinha v1)
   - O servidor guarda cada pedido/cliente em uma linha e numera cada mudança (rev).
   - O painel guarda uma "foto" de como cada pedido veio do servidor (_snap). Ao salvar,
     manda SÓ os pedidos/clientes que ficaram diferentes da foto (nunca o banco inteiro).
   - Ao puxar, pede só o que mudou depois do último rev visto (/estado?desde=N).
   ============================================================================ */
var _revNum=0;            // último rev (número) aplicado do servidor
var _snapP={}, _snapC={}; // id -> JSON do jeito que veio do servidor
function semRev_(o){ var c=Object.assign({},o); delete c._rev; return JSON.stringify(c); }
function snapCli_(c){ return JSON.stringify({bloq:!!c.bloq, obsInterna:c.obsInterna||''}); }
function ordenarPedidos_(){ S.pedidos.sort(function(a,b){ return (parseInt(String(b.id).replace(/\D/g,''),10)||0)-(parseInt(String(a.id).replace(/\D/g,''),10)||0); }); }
function cloudPush(cfg){
  if(!CLOUD) return Promise.resolve(true);
  if(APP_MODE!=='admin') return Promise.resolve(true);
  var ped=(S.pedidos||[]).filter(function(p){ return p && p.id && _snapP[p.id]!==undefined && _snapP[p.id]!==semRev_(p); });
  var cli=(S.clientes||[]).filter(function(c){ return c && c.whats && _snapC[c.whats]!==undefined && _snapC[c.whats]!==snapCli_(c); })
                          .map(function(c){ return {whats:c.whats, bloq:!!c.bloq, obsInterna:c.obsInterna||''}; });
  if(!ped.length && !cli.length) return Promise.resolve(true);
  _pushing++; _lastPushTs=Date.now();
  var body={pedidos:ped, clientes:cli};
  function envia(){ return apiCall('PUT','/estado',body,true).then(function(res){ return res.status===200 && res.json && res.json.ok; }); }
  return envia().then(function(ok){ return ok?true:envia(); }).catch(function(){ return false; })
    .then(function(ok){
      _pushing=Math.max(0,_pushing-1);
      if(ok){ ped.forEach(function(p){ _snapP[p.id]=semRev_(p); }); cli.forEach(function(c){ var x=S.clientes.filter(function(k){ return k.whats===c.whats; })[0]; if(x) _snapC[c.whats]=snapCli_(x); }); }
      return ok;
    });
}
function aplicarConfig_(d){
  if(Array.isArray(d.produtos)){ S.produtos=d.produtos; _cardDoServidor=true; }
  if(Array.isArray(d.categorias)&&d.categorias.length) S.categorias=d.categorias;
  if(d.loja && d.loja.nome) S.loja=d.loja;
  if(Array.isArray(d.bairros)) S.bairros=d.bairros;
  if(Array.isArray(d.promos)) S.promos=d.promos;
  if(Array.isArray(d.equipe)) S.equipe=d.equipe;
  if(d.cardRev!=null) _cardRev=d.cardRev;
}
function aplicarNuvem(row){
  if(!row || !row.data) return false;
  if(_lastPushTs && (Date.now()-_lastPushTs)<1500 && _pushing>0) return false;
  var d=row.data, rv=parseInt(row.rev,10)||0;
  aplicarConfig_(d);
  if(!row.parcial){
    S.pedidos=(d.pedidos||[]); S.clientes=(d.clientes||[]); S.audit=d.audit||[];
    _snapP={}; _snapC={};
    S.pedidos.forEach(function(p){ _snapP[p.id]=semRev_(p); });
    S.clientes.forEach(function(c){ _snapC[c.whats]=snapCli_(c); });
  } else {
    (d.pedidos||[]).forEach(function(p){
      var i=-1; for(var k=0;k<S.pedidos.length;k++){ if(S.pedidos[k].id===p.id){ i=k; break; } }
      if(i>=0 && _snapP[p.id]!==undefined && _snapP[p.id]!==semRev_(S.pedidos[i])) return;   // mudança local ainda não enviada: mantém a local
      if(i>=0) S.pedidos[i]=p; else S.pedidos.push(p);
      _snapP[p.id]=semRev_(p);
    });
    (d.clientes||[]).forEach(function(c){
      var i=-1; for(var k=0;k<S.clientes.length;k++){ if(S.clientes[k].whats===c.whats){ i=k; break; } }
      if(i>=0) S.clientes[i]=c; else S.clientes.unshift(c);
      _snapC[c.whats]=snapCli_(c);
    });
  }
  ordenarPedidos_();
  if(rv>_revNum) _revNum=rv;
  lastRev=String(_revNum);
  garantirEstado_();
  autoImprimir_();
  return true;
}
// Pedidos DO CLIENTE: o servidor devolve só os deste WhatsApp (o cliente nunca baixa o estado geral)
function aplicarMeusPedidos_(r){
  if(!r || !Array.isArray(r.pedidos)) return false;
  lastRev=r.rev||lastRev;
  S.pedidos=r.pedidos;
  try{ localStorage.setItem(LSKEY, JSON.stringify(cacheLeve_(S))); }catch(e){}
  return true;
}
function cloudPull(){
  if(!CLOUD) return Promise.resolve();
  if(UI._renderPendente){ var ae=document.activeElement; if(!(ae&&/^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName||'')) && $('modal-root').hidden){ UI._renderPendente=false; render(); } }
  if(_pushing>0) return Promise.resolve();
  if(APP_MODE==='admin' && !(UI.adm&&UI.adm.logged)) return Promise.resolve();
  if(APP_MODE!=='admin' && !(estaLogado() && cliToken_())) return Promise.resolve();
  return apiGet('/estado/rev').then(function(r){
    if(_pushing>0) return;
    var rev = r && r.rev;
    if(!rev || rev===lastRev) return;
    if(APP_MODE!=='admin') return apiGet('/meus-pedidos',true).then(function(m){ if(aplicarMeusPedidos_(m)) render(); });
    var url=_revNum>0?('/estado?desde='+_revNum):'/estado';
    return apiGet(url,true).then(function(r2){ if(_pushing>0) return; if(r2&&r2.data&&aplicarNuvem(r2)) renderSemAtrapalhar_(); });
  });
}
// não redesenha enquanto alguém digita no painel (ex.: cadastro de produto aberto)
function renderSemAtrapalhar_(){
  var ae=document.activeElement;
  if(ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName||'')){ UI._renderPendente=true; return; }
  if(!$('modal-root').hidden && UI.adm && UI.adm._pedit){ UI._renderPendente=true; return; }
  render();
}
function cloudSubscribe(){ /* sem realtime no VPS; o poll de 5s cobre a sincronização */ }
function cloudBoot(){
  initUI(); seed(); load(); restaurarSessaoAdm_(); restoreChk(); render(); admOnReady_();   // pinta na hora com cache local; o VPS sobrescreve em seguida
  refreshCliente();   // garante o token do cliente logado e puxa a conta/endereços dele
  // NUNCA sobe o seed/estado local pro servidor no boot (foi o que zerou tudo em 29/09). Só baixa.
  if(APP_MODE==='admin'){ if(UI.adm.logged) apiGet('/estado',true).then(function(r){ if(r&&r.data&&aplicarNuvem(r)) render(); }); }
  else if(estaLogado()) garantirTokenCliente_(UI.me.tel,UI.me.nome).then(function(g){ if(g.ok) return apiGet('/meus-pedidos',true).then(function(m){ if(aplicarMeusPedidos_(m)) render(); }); });
  cloudSubscribe();
  pullCardapio();                 // cardápio na hora (canal leve)
  setInterval(cloudPull, 5000);   // pedidos: a cada 5s (puxa só o rev; baixa o estado só quando muda)
  setInterval(pullCardapio, 4000);// cardápio (esgotado/disponível): a cada 4s, leve e independente dos pedidos
  if(APP_MODE==='admin') setInterval(function(){ manterSessaoAdm_(true); }, 10*60000);   // v7: renova a sessão de 8h enquanto o painel está aberto
}

if(CLOUD && !PREVIEW){
  cloudBoot();
  window.addEventListener('focus', function(){ cloudPull(); pullCardapio(); refreshCliente(); admOnReady_(); });
  if(typeof document!=='undefined') document.addEventListener('visibilitychange', function(){ if(document.hidden){ persistChk(); } else { cloudPull(); pullCardapio(); refreshCliente(); admOnReady_(); } });
  window.addEventListener('pagehide', function(){ persistChk(); });
} else {
  if(bc){ bc.onmessage=function(ev){ if(ev&&ev.data&&ev.data!==lastRev){ lastRev=ev.data; if(reloadShared()) render(); } }; }
  window.addEventListener('storage', function(e){ if(e.key===LSKEY||e.key===REVKEY) syncCheck(); });
  window.addEventListener('focus', syncCheck);
  if(typeof document!=='undefined') document.addEventListener('visibilitychange', function(){ if(!document.hidden) syncCheck(); });
  setInterval(syncCheck, 1000);
  boot();
}
if(typeof window!=='undefined') setInterval(clockWatch, 30000);   // vira Aberto/Fechado sozinho ao cruzar o horário

/* ============================================================================
   APP INSTALÁVEL (PWA)
   - Registra o service worker (sw.js): o app abre mais rápido e funciona como app de verdade.
   - No app do cliente, mostra um aviso pequeno no topo convidando a instalar, só para quem ainda não instalou:
       · Android (Chrome, Samsung, Edge): o botão "Instalar" abre a janela de instalação do próprio celular.
       · iPhone: o botão mostra o passo a passo (Compartilhar → Adicionar à Tela de Início).
       · Dentro do Instagram/Facebook não dá para instalar: o aviso ensina a abrir no navegador.
   - "Agora não" esconde o aviso por 3 dias. Depois de instalado, ele não aparece mais.
   ============================================================================ */
IC.share='<path d="M12 3v12"/><path d="M8 7l4-4 4 4"/><path d="M5 11v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8"/>';
IC.addsq='<rect x="3" y="3" width="18" height="18" rx="4"/><path d="M12 8v8M8 12h8"/>';
IC.dots='<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>';
IC.download='<path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M5 21h14"/>';
var PWA_ADIADO='gordinha_pwa_adiado', PWA_INSTALADO='gordinha_pwa_instalado', PWA_DIAS=3;
var _pwaEvt=null, _pwaTimer=null;
function pwaStandalone_(){
  try{ return (window.matchMedia && (matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: fullscreen)').matches)) || window.navigator.standalone===true; }catch(e){ return false; }
}
function pwaPlataforma_(){
  var ua=navigator.userAgent||'';
  if(/Instagram|FBAN|FBAV|FB_IAB|FBIOS|Line\//i.test(ua)) return 'inapp';
  if(/iPhone|iPad|iPod/i.test(ua) || (navigator.platform==='MacIntel' && navigator.maxTouchPoints>1)) return 'ios';
  return 'outro';
}
function pwaPodeMostrar_(){
  if(APP_MODE!=='cliente' || pwaStandalone_()) return false;
  try{
    if(localStorage.getItem(PWA_INSTALADO)) return false;
    var t=parseInt(localStorage.getItem(PWA_ADIADO)||'0',10);
    if(t && Date.now()-t < PWA_DIAS*864e5) return false;
  }catch(e){}
  var pl=pwaPlataforma_();
  return pl==='ios' || pl==='inapp' || !!_pwaEvt;   // no Android só quando o próprio celular diz que dá para instalar
}
function pwaEsconder_(){
  var b=document.getElementById('pwa-bar'); if(!b) return;
  b.classList.remove('on'); setTimeout(function(){ if(b.parentNode) b.parentNode.removeChild(b); },400);
}
function pwaMostrar_(){
  if(document.getElementById('pwa-bar') || !pwaPodeMostrar_()) return;
  var inapp=pwaPlataforma_()==='inapp';
  var b=document.createElement('div');
  b.id='pwa-bar'; b.className='pwa-bar'; b.setAttribute('role','dialog'); b.setAttribute('aria-label','Instalar o app da Gordinha');
  b.innerHTML='<img src="assets/icone-192.png" alt="">'+
    '<div class="pb-tx"><strong>Instale o app da Gordinha</strong><span>'+(inapp?'Abra no navegador para instalar no celular.':'Peça mais rápido, direto da tela do celular.')+'</span></div>'+
    '<button class="pb-ok" data-action="pwa-instalar">'+(inapp?'Como?':'Instalar')+'</button>'+
    '<button class="pb-x" data-action="pwa-depois" aria-label="Agora não">'+ic('x')+'</button>';
  document.body.appendChild(b);
  setTimeout(function(){ b.classList.add('on'); },30);
}
function pwaAgendar_(ms){
  if(APP_MODE!=='cliente') return;
  clearTimeout(_pwaTimer);
  _pwaTimer=setTimeout(function tenta(){
    if(!pwaPodeMostrar_()) return;
    var mr=document.getElementById('modal-root');
    if(mr && !mr.hidden){ _pwaTimer=setTimeout(tenta,3000); return; }   // espera fechar o pop-up que estiver aberto (termos, produto...)
    pwaMostrar_();
  },ms);
}
function pwaAdiar_(){ try{ localStorage.setItem(PWA_ADIADO,String(Date.now())); }catch(e){} pwaEsconder_(); }
function pwaInstalado_(){ try{ localStorage.setItem(PWA_INSTALADO,'1'); localStorage.removeItem(PWA_ADIADO); }catch(e){} pwaEsconder_(); }
function pwaPassoIos_(){
  modal('<div class="center"><img class="pwa-ic" src="assets/icone-192.png" alt=""><h2>Instalar no iPhone</h2>'+
    '<p style="color:var(--text2);margin:0 0 4px">Leva 10 segundos e o ícone da Gordinha fica na sua tela, igual a um app.</p></div>'+
    '<ol class="pwa-passos">'+
    '<li><span class="pp-n">1</span><span>Toque no botão <strong>Compartilhar</strong> '+ic('share','pp-ic')+' na barra do Safari (embaixo ou no topo da tela).</span></li>'+
    '<li><span class="pp-n">2</span><span>Role a lista e toque em <strong>Adicionar à Tela de Início</strong> '+ic('addsq','pp-ic')+'.</span></li>'+
    '<li><span class="pp-n">3</span><span>Toque em <strong>Adicionar</strong>. Pronto: é só abrir pelo ícone da Gordinha.</span></li></ol>'+
    '<div class="sticky-cta"><button class="btn btn-primary btn-block" data-action="close-modal">Entendi</button></div>',true);
}
function pwaPassoInapp_(){
  modal('<div class="center"><img class="pwa-ic" src="assets/icone-192.png" alt=""><h2>Abra no navegador</h2>'+
    '<p style="color:var(--text2);margin:0 0 4px">Dentro do Instagram ou do Facebook o celular não deixa instalar apps. Abra este link no navegador:</p></div>'+
    '<ol class="pwa-passos">'+
    '<li><span class="pp-n">1</span><span>Toque nos <strong>três pontinhos</strong> '+ic('dots','pp-ic')+' no canto de cima da tela.</span></li>'+
    '<li><span class="pp-n">2</span><span>Escolha <strong>Abrir no navegador</strong> (ou <strong>Abrir no Chrome</strong> / <strong>Abrir no Safari</strong>).</span></li>'+
    '<li><span class="pp-n">3</span><span>Lá vai aparecer o convite para instalar o app da Gordinha.</span></li></ol>'+
    '<div class="sticky-cta"><button class="btn btn-primary btn-block" data-action="pwa-copiar">'+ic('copy')+' Copiar o link</button>'+
    '<button class="btn btn-ghost btn-block" style="margin-top:8px" data-action="close-modal">Fechar</button></div>',true);
}
on('pwa-depois',function(){ pwaAdiar_(); });
on('pwa-instalar',function(){
  var pl=pwaPlataforma_();
  if(_pwaEvt){
    var ev=_pwaEvt; _pwaEvt=null; pwaEsconder_();
    try{
      ev.prompt();
      ev.userChoice.then(function(r){ if(r && r.outcome==='accepted') pwaInstalado_(); else pwaAdiar_(); }).catch(function(){});
    }catch(e){ pwaAdiar_(); }
    return;
  }
  pwaAdiar_();   // depois de ver o passo a passo, não insiste por 3 dias
  if(pl==='inapp') pwaPassoInapp_(); else pwaPassoIos_();
});
on('pwa-copiar',function(){
  var url=location.origin+location.pathname;
  function ok(){ closeModal(); toast('Link copiado! Cole no navegador.','ok'); }
  try{ navigator.clipboard.writeText(url).then(ok,function(){ toast(url,'info'); }); }catch(e){ toast(url,'info'); }
});
if(typeof window!=='undefined'){
  window.addEventListener('beforeinstallprompt',function(e){
    e.preventDefault();             // segura a janela do Chrome para abrir pelo nosso botão
    _pwaEvt=e;
    pwaAgendar_(2500);
  });
  window.addEventListener('appinstalled',function(){ _pwaEvt=null; pwaInstalado_(); if(APP_MODE==='cliente') toast('App instalado! Procure o ícone da Gordinha na sua tela.','ok'); });
  if('serviceWorker' in navigator && (location.protocol==='https:' || location.hostname==='localhost' || location.hostname==='127.0.0.1')){
    navigator.serviceWorker.register('sw.js').catch(function(){});
  }
  if(pwaPlataforma_()!=='outro') pwaAgendar_(2500);   // iPhone e Instagram não avisam sozinhos: mostra pelo tempo
}
