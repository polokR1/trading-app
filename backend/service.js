"use strict";

const engine=require("../engine");
const {Store}=require("./store");
const schema=require("./validation");
const adapters=require("./adapters");
const clone=value=>structuredClone(value);
const stopped=()=>({spot:false,futures:false});
function error(code,message) {return Object.assign(new Error(message),{code});}
function limits(config) {
  return {sessionLossPct:config.sessionLossPct,drawdownPct:config.drawdownPct,volatilityPct:config.volatilityPct};
}

class TradingService {
  constructor(root) {
    this.stores={}; this.states={}; this.revisions={};
    this.running=stopped(); this.fault=false; this.closed=false;
    try {
      for(const environment of schema.ENVIRONMENTS) {
        const store=this.stores[environment]=new Store(root,environment);
        let loaded=store.load();
        if(!loaded) {
          const snapshot={
            environment,accounts:environment==="paper"?engine.createState():null,
            configs:{spot:{...schema.DEFAULT_CONFIG},futures:{...schema.DEFAULT_CONFIG}},halted:false
          };
          const revision=store.save(snapshot,0,{type:"initialize"});
          loaded={snapshot,revision};
        }
        schema.persisted(loaded.snapshot,environment);
        this.states[environment]=loaded.snapshot;
        this.revisions[environment]=loaded.revision;
      }
    } catch(cause) {
      this.close();
      cause.fatal=true;
      throw cause;
    }
  }

  snapshot(environment) {
    const state=this.states[environment];
    const capabilities=adapters.capabilities(environment);
    if(this.fault || this.closed) {
      capabilities.canTrade=false;
      capabilities.reason="Silnik zatrzymany po błędzie zapisu lub zamknięciu. Wymagany restart i sprawdzenie danych.";
    }
    const figures=state.accounts?{}:null;
    const risks=state.accounts?{}:null;
    if(state.accounts) for(const market of schema.MARKETS) {
      figures[market]=engine.metrics(state.accounts[market],market);
      risks[market]=engine.assessRisk(state.accounts[market],market,limits(state.configs[market]));
    }
    return clone({...state,revision:this.revisions[environment],
      running:environment==="paper"?this.running:stopped(),capabilities,figures,risks});
  }

  commit(environment,next,event) {
    schema.persisted(next,environment);
    try {
      const revision=this.stores[environment].save(next,this.revisions[environment],event);
      this.states[environment]=next;
      this.revisions[environment]=revision;
    } catch {
      this.fault=true; this.running=stopped();
      throw Object.assign(error("STORAGE_ERROR","Nie zapisano operacji. Silnik został zatrzymany; sprawdź lokalne dane przed restartem."),{fatal:true});
    }
  }

  advance(next,market) {
    const account=next.accounts[market],config=next.configs[market];
    engine.advance(account,market,engine.syntheticPrice(account.step+1),limits(config));
    if(!next.halted && config.auto && !account.position && account.step>account.lastExit+1) {
      const side=engine.signal(account.prices,config.strategy);
      if(side && !(market==="spot" && side==="short")) {
        engine.open(account,market,side,config.risk,config.size,config.leverage,limits(config));
        // Entry fees and the estimated exit fee can themselves cross a limit.
        engine.enforceLimits(account,market,limits(config));
      }
    }
  }

  dispatch(command) {
    schema.command(command);
    const {type,environment,market}=command;
    if(type==="snapshot") return this.snapshot(environment);
    if(this.fault || this.closed) throw Object.assign(error("STORAGE_ERROR","Silnik wymaga ponownego uruchomienia i sprawdzenia zapisu."),{fatal:true});
    if(type!=="configure") adapters.requirePaper(environment);
    const next=clone(this.states[environment]);
    const config=market?next.configs[market]:null;
    if(next.halted && (type==="open" || (type==="run" && command.enabled))) {
      throw error("HALTED","Aktywne zatrzymanie awaryjne. Najpierw jawnie odblokuj Paper.");
    }
    switch(type) {
      case "configure":
        next.configs[market]={...config,...command.patch};
        if(next.accounts) engine.enforceLimits(next.accounts[market],market,limits(next.configs[market]));
        break;
      case "open": {
        const order=engine.open(next.accounts[market],market,command.side,config.risk,config.size,config.leverage,limits(config));
        if(order.error) throw error("ORDER_REJECTED",order.error);
        engine.enforceLimits(next.accounts[market],market,limits(config));
        break;
      }
      case "close":
        engine.close(next.accounts[market],market);
        engine.enforceLimits(next.accounts[market],market,limits(config));
        break;
      case "step": this.advance(next,market); break;
      case "run": break; // Runtime flag is applied only after durable acknowledgement.
      case "kill": next.halted=true; break;
      case "arm": next.halted=false; break;
    }
    this.commit(environment,next,{type,...(market?{market}:{})});
    if(type==="run") this.running[market]=command.enabled;
    if(type==="kill" || type==="arm") this.running=stopped();
    return this.snapshot(environment);
  }

  tick() {
    if(this.fault || this.closed || !Object.values(this.running).some(Boolean)) return;
    const next=clone(this.states.paper);
    for(const market of schema.MARKETS) if(this.running[market]) this.advance(next,market);
    this.commit("paper",next,{type:"tick"});
    return this.snapshot("paper");
  }

  close() {
    if(this.closed) return;
    this.closed=true; this.running=stopped();
    for(const store of Object.values(this.stores)) store.close();
  }
}
module.exports={TradingService};
