"use strict";

// Display only. Never send a reformatted message to an agent or save it as the source.
globalThis.snoutPresentation = ({el,button,copy,name,num}) => {
  // Providers count cache reads and writes separately from new input and output.
  const tokenCount = (t) => (t?.input || 0) + (t?.output || 0) + (t?.cacheRead || 0) + (t?.cacheWrite || 0);
  /** The models a task moved through, in order, with what switching kept out of the next prompt. */
  function chainLine(turns,aiIcon,agentName,short) {
    const steps = [];
    for (const t of turns) if (steps.at(-1) !== t.agent) steps.push(t.agent);
    const reduction = estimatedReduction(turns);
    return el("p","chain",...steps.flatMap((a,i) => [i ? el("span","chain-sep","→") : null,aiIcon(a),el("span","",agentName(a))]),
      el("span","chain-sep","·"),el("span","",turns.length + (turns.length === 1 ? " turn" : " turns")),
      reduction ? el("span","chain-sep","·") : null,reduction ? el("span","saving",short(reduction) + " fewer context tokens (est.)") : null);
  }
  /** Match an earlier successful sender, including across failed retries. */
  function handoffEstimate(turn, turns, index) {
    let source;
    if (turn.handoffId && Number.isInteger(index) && index <= turns.length) {
      for (let i=index-1; i>=0; i--) {
        const t=turns[i];
        if (t.ok === true && !t.interrupted && t.postHandoffId === turn.handoffId) { source=t; break; }
      }
    }
    const reduction = source && turn.ok === true && !turn.interrupted && source.agent && turn.agent && source.agent !== turn.agent &&
      Number.isFinite(source.contextTokens) && source.contextTokens > 0 &&
      Number.isFinite(turn.handoffTokensEst) && turn.handoffTokensEst > 0
      ? Math.max(0,source.contextTokens - turn.handoffTokensEst) : 0;
    return {source,reduction};
  }
  /** Estimated reduction in the context sent to other agents. */
  function estimatedReduction(turns = []) {
    return turns.reduce((sum,t,i) => sum + handoffEstimate(t,turns,i).reduction,0);
  }
  function latestTurn(chat) {
    const live = chat?.live?.at(-1);
    const turns = chat?.view?.thread?.turns || [];
    // A live entry stays in the timeline after its saved receipt arrives.
    return live && (live.index == null || live.index >= turns.length) ? live : turns.at(-1);
  }
  function lastContext(chat) {
    const count = latestTurn(chat)?.contextTokens;
    return Number.isFinite(count) && count > 0 ? count : 0;
  }
  function tokenLabel(tokens) {
    const count = tokenCount(tokens);
    return count ? num(count) + (count === 1 ? " token" : " tokens") : "Usage unavailable";
  }
  const reference = (label,id) => el("details","source-text",el("summary","",label),el("code","text",id));
  function original(label, text) {
    const source = el("pre","result-preview");
    const details = el("details","source-text",el("summary","",label),
      source,button("Copy original",() => copy(text,"Copied."),"ghost compact-button"));
    // Keep collapsed replies out of find-in-page results and the accessibility tree.
    details.addEventListener("toggle",() => { source.textContent = details.open ? text : ""; });
    return details;
  }

  // Titles may be truncated long before the actual instruction in a desktop pickup.
  const pickupTitle = /^Snout checkpoint ho_\d{14}_[a-f0-9]{6}(?:\s+Read\b|…|$)/;
  const pickup = /^Snout checkpoint (ho_\d{14}_[a-f0-9]{6})\s+Read \.snout\/handoffs\/\1\.json in this project as context only\. Stop if missing or the ID differs\. Summarize the next step and deferred work\. Do not edit files\.$/;
  function promptContent(text) {
    if (!pickup.test(text?.trim() || "")) return text;
    return [el("p","","Check the saved handoff, then summarize next steps and deferred work. Stop if the checkpoint is missing or doesn’t match. Leave files unchanged."),
      original("Original request",text)];
  }

  // A transfer receipt has multiple labelled references, including a handoff marker.
  // Ordinary issues, case IDs, code samples and standalone IDs keep their exact text.
  const opaque = /^(?:[A-Za-z][A-Za-z0-9]{1,18}[-_][A-Za-z0-9_-]{3,64}|[a-fA-F0-9]{8,64})$/;
  const plainField = line => line.replace(/^\s*(?:[-*]\s+)?/,"").replace(/[*`]/g,"").trim();
  function transferField(line) {
    const m = /^((?:desktop )?pickup|policy|review|return|handoff|transfer|checkpoint|session|correlation|tracking|receipt)(?: (?:ID|tag|code|key|reference))?[: ]+([\w-]+)(?: \(([^()]+)\))?\.?$/i.exec(plainField(line));
    if (!m || !opaque.test(m[2]) || !/\d|[A-Z]{3}/.test(m[2])) return null;
    const role = m[1].toLowerCase();
    return {role:role[0].toUpperCase()+role.slice(1),id:m[2],status:m[3]};
  }
  function deferredLabel(text) {
    const value = plainField(text);
    const repeated = /^(.+?)\s*\(deferred (?:topic|work):\s*(.+?)\)\.?$/i.exec(value);
    return repeated && repeated[1].trim().toLowerCase() === repeated[2].trim().toLowerCase()
      ? repeated[1].trim() : text;
  }
  function transferReport(text) {
    if (!/\b(?:pickup|return|handoff|checkpoint|transfer|session) (?:ID|tag|code|key|reference)\b|\bdesktop pickup:/i.test(text) || /```|~~~/.test(text)) return null;
    let compact;
    const lines = text.split(/\r?\n/).flatMap((line,index) => {
      const fields = line.replace(/^(?:claude|codex|antigravity|gemini|grok):\s*/i,"").split(/\s+[—–]\s+|;\s+/);
      if (fields.length < 2) return [line];
      if (transferField(fields[0])) { compact = true; return fields; }
      if (!index && opaque.test(plainField(fields[0])) && transferField(fields[1])) {
        compact = true;
        return fields;
      }
      return [line];
    });
    const refs = lines.map(transferField), roles = new Set(refs.filter(Boolean).map(r=>r.role));
    if (roles.size < 2 || ![...roles].some(r=>/pickup|return|handoff|checkpoint|transfer|session/i.test(r))) return null;
    const rows = [];
    for (const [i,line] of lines.entries()) {
      if (!line.trim() || (!i && compact && opaque.test(plainField(line)))) continue;
      const ref = refs[i];
      if (ref && (compact || /:| (?:ID|tag|code|key|reference)\b/i.test(line))) {
        if (ref.status) rows.push(ref.role+" · "+ref.status.replace(/^(?:still )?marked /i,""));
        continue;
      }
      const plain = plainField(line);
      if (/^openTasks, nextPointers, and unresolvedErrors are all empty\.$/i.test(plain)) {
        rows.push("No next steps or unresolved errors were recorded.");
        continue;
      }
      const recorded = /^The (?:handoff's )?recorded objective \((.+)\) was already captured in agentSteps:$/i.exec(plain);
      if (recorded) { rows.push("Already recorded · "+recorded[1]); continue; }
      const followup = /^Pending follow-up implied by .+?:\s*verifying review ([\w-]+)(.*)$/i.exec(plain);
      if (followup && refs.some(ref=>ref?.role==="Review" && ref.id===followup[1])) {
        rows.push("Suggestion · Verify the review"+followup[2]);
        continue;
      }
      const topic = deferredLabel(line);
      if (topic !== line) { rows.push(topic); continue; }
      const fact = /^(outcome window|escalation threshold|deferred topic):\s*(.+)$/i.exec(plain);
      if (fact) {
        const label = /^deferred/i.test(fact[1]) ? "Deferred" : fact[1][0].toUpperCase()+fact[1].slice(1);
        rows.push(label+" · "+fact[2]);
        continue;
      }
      rows.push(line.replace(/`?\bagentSteps\b`?/g,"agent history")
        .replace(/\b([Vv]erifying review) `?([\w-]+)`?(?= \()/g,(all,action,id) =>
          refs.some(ref => ref?.role==="Review" && ref.id===id) ? action : all));
    }
    return rows.length ? rows : ["Handoff references · " + [...roles].join(", ")];
  }
  function displayReport(text) {
    if (/```|~~~/.test(text)) return text;
    const s = text.replace(/\b([Vv]erified checkpoint) `?(ho_\d{14}_[a-f0-9]{6})`?(?: in (?:\[\2\.json\]\(\[local path\]\)|\2\.json))?/g,"$1");
    const rows = transferReport(s);
    return rows || s !== text ? (rows?.join("\n") || s).replace(/[ \t]+(?=#{2,4} )/g,"\n") : text;
  }

  /** Strip internal agent harness frames, subagent boilerplate, and verbose MCP preambles so regular users see clean summaries. */
  function cleanDisplayText(raw, max = 140) {
    let s = String(raw || "");
    if (pickupTitle.test(s)) s = pickup.test(s.trim()) ? "Summarize next steps and deferred work without editing files" : "Continue from a saved handoff";
    else s = displayReport(s).replace(/(^|\s)#{1,6}\s+/g,"$1").replace(/\*\*([^*\n]+)\*\*|`([^`\n]+)`/g,"$1$2");
    const afterReport = s.match(/The report follows:\s*([\s\S]*)/i);
    if (afterReport && /subagent|agent-message|model output/i.test(s.slice(0, afterReport.index || 0))) s = afterReport[1];
    s = s.replace(/<(?:system-reminder|task-notification|CONTEXT_SUMMARY|USER_REQUEST|command-message)[^>]*>[\s\S]*?<\/(?:system-reminder|task-notification|CONTEXT_SUMMARY|USER_REQUEST|command-message)>/gi," ");
    s = s.replace(/<\/?(?:agent-message|system-reminder|task-notification|CONTEXT_SUMMARY|USER_REQUEST|command-message|tool-output)[^>]*>/gi," ");
    s = s.replace(/\[Subagent hand-back\][^.]*\.(?:\s*(?:It is model output|The harness indents|Notes above this frame)[^.]*\.)*/gi," ");
    s = s.replace(/Sources read:\s*(?:\([A-Z]\)\s*https?\[local path\][^,.;]*[,;.]?\s*)+/gi," ");
    s = s.replace(/https?\[local path\]/gi,"");
    s = s.replace(/^Using the connected [^,]+? MCP server,\s*/i,"");
    s = s.replace(/\s*\(read-only,?\s*make zero edits\)/gi,"");
    s = s.replace(/\s*Keep your answer concise\.?/gi,"");
    s = s.replace(/\bproject\s+[A-Za-z0-9]{14,28}\b/g,"this project");
    s = s.replace(/\s+/g," ").trim();
    if (!s) return "";
    if (s.length <= max) return s;
    const cut = s.slice(0,Math.max(1,max - 1));
    const end = cut.search(/\s+\S*$/);
    return (end > max * 0.45 ? cut.slice(0,end) : cut).trimEnd() + "…";
  }
  function cleanObjective(item, max = 96) {
    const cleaned = cleanDisplayText(item?.objective,max);
    if (cleaned && cleaned.length >= 6 && !/^\(\d+\)\s*Model IDs/i.test(cleaned)) return cleaned;
    const fromVerdict = cleanDisplayText(item?.evidence?.verdict,max);
    if (fromVerdict) return fromVerdict;
    const fromTask = cleanDisplayText(item?.openTasks?.[0],max);
    if (fromTask) return fromTask;
    const files = (item?.changedFiles || []).map((f) => typeof f === "string" ? f : f.path).filter(Boolean);
    if (files.length) return "Handoff for " + (files.length === 1 ? files[0] : files.length + " files");
    return item?.sourceHarness ? "Saved session from " + name(item.sourceHarness) : "Saved handoff";
  }

  // Build only text nodes, lists, inline code and emphasis. Never follow links from chat.
  function inline(text) {
    const parts = [];
    let last = 0;
    for (const m of text.matchAll(/`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]{1,160})\]\(\[local path\]\)/g)) {
      if (m.index > last) parts.push(text.slice(last,m.index));
      parts.push(m[1] ? el("code","inline-code",m[1]) : m[2] ? el("strong","",m[2]) : m[3]);
      last = m.index + m[0].length;
    }
    if (last < text.length) parts.push(text.slice(last));
    return parts;
  }
  function prose(text) {
    const parts = [];
    if (!/^(?:#{1,6}|\s*[-*])\s+/m.test(text)) return text.trim() ? [el("p","",...inline(text.trim()))] : [];
    let list;
    for (const line of text.trim().split(/\r?\n/)) {
      const item = /^\s*[-*]\s+(.+)/.exec(line);
      if (item) {
        if (!list) { list = el("ul","reply-list"); parts.push(list); }
        list.append(el("li","",...inline(item[1])));
        continue;
      }
      list = null;
      if (!line.trim()) continue;
      const heading = /^#{1,6}\s+(.+)/.exec(line);
      parts.push(heading ? el("h4","reply-heading",...inline(heading[1])) : el("p","",...inline(line)));
    }
    return parts;
  }
  function replyContent(raw, verdict) {
    // The receipt already shows the review outcome in plain language. Keep
    // the protocol line in Original reply, never strip it from ordinary chat.
    const header = verdict && raw.match(/^\s*(FINDINGS|CLEAN|INCOMPLETE)[ \t]*\r?\n\s*(?=\S)/);
    const text = displayReport(header && header[1].toLowerCase() === verdict ? raw.slice(header[0].length) : raw);
    const parts = [];
    let from = 0;
    for (const match of text.matchAll(/^```([a-z0-9_+-]{0,24})[ \t]*\r?\n([\s\S]*?)^```[ \t]*(?:\r?\n|$)/gmi)) {
      parts.push(...prose(text.slice(from,match.index)));
      const code = match[2].replace(/\r?\n$/,"");
      parts.push(el("div","code-block",el("div","code-top",el("span","mono",match[1] || "Code"),
        button("Copy",() => copy(code,"Code copied."),"compact-button")),el("pre","",el("code","",code))));
      from = match.index + match[0].length;
    }
    parts.push(...prose(text.slice(from)));
    if (text !== raw || /(?:^#{1,6} |^\s*[-*] |\*\*|`|\]\(\[local path\]\))/m.test(raw))
      parts.push(original("Original reply",raw));
    return parts;
  }

  function taskList(tasks,cls = "panel-section") {
    if (!tasks?.length) return null;
    const source = tasks.join("\n");
    if (transferReport(source)) return el("div",cls,el("h3","","Handoff notes"),
      el("div","msg-text",...replyContent(source)));
    return el("div",cls,el("h3","","Open tasks"),
      el("ol","timeline",...tasks.map(t => el("li","text",t))));
  }
  function handoffNotes(cp) {
    const ev = cp.evidence;
    const rows = [];
    const note = (label,text,ok) => rows.push({label,text,ok});
    for (const b of cp.blockers || []) note("Blocked",b,false);
    const tasks = cp.openTasks || [];
    const grouped = transferReport(tasks.join("\n"));
    for (const task of grouped || tasks) {
      const deferred = /^deferred(?: work| topic| task)?\s*[:·]\s*(.+)/i.exec(task);
      if (deferred) note("Deferred",deferred[1]);
      else if (grouped) {
        const field = /^(Suggestion|Review|Already recorded|Outcome window|Escalation threshold) · (.+)$/i.exec(task);
        if (field) note(field[1],field[2]);
        else note(/\b(implied|possible|suggested)\b/i.test(task) ? "Suggestion" : "Context",task);
      }
      else note("Next",task,false);
    }
    for (const d of (cp.decisions || []).slice(0,2)) note("Decision",d.replace(/^Decision:\s*/i,""));
    if (ev?.verdict) note("Unverified assessment",ev.verdict);
    else if (cp.steps?.length) {
      const step = cp.steps[0].replace(/^(?:codex|claude|antigravity|gemini|grok):\s*/i,"");
      const report = step.includes(" → ") ? step.slice(step.indexOf(" → ")+3) : step;
      const fields = transferReport(report);
      if (fields) {
        for (const line of fields) {
          const split = line.indexOf(" · ");
          if (split > 0 && split < 32) note(line.slice(0,split),line.slice(split+3));
          else note("Agent report · unverified",line);
        }
      } else {
        const deferred = /(?:^|\s)#{2,4}\s+Deferred(?: work)?\s+([^#]+)$/i.exec(report);
        if (deferred) note("Deferred",deferredLabel(deferred[1]));
        const result = deferred ? report.slice(0,deferred.index).trim() : report;
        if (result) note("Agent report · unverified",result);
      }
    }
    if (cp.testStatus) note(cp.testStatus.passed ? "Test passed" : "Test failed",cp.testStatus.command,!!cp.testStatus.passed);
    for (const e of (ev?.edgeCases || []).slice(0,2)) note("Watch for",e,false);
    return rows;
  }
  function highlights(packet, shown = "") {
    const notes = handoffNotes({...packet,steps:packet.agentSteps,decisions:packet.decisions?.map(d=>d.text)});
    const priority = label => ["Blocked","Next","Decision","Deferred","Suggestion"].includes(label) ? 0
      : ["Context","Already recorded"].includes(label) ? 2 : 1;
    notes.sort((a,b) => priority(a.label)-priority(b.label));
    return notes.filter(n=>!(n.label==="Agent report · unverified" && shown.includes(n.text))).slice(0,4).map(({label,text}) => el("p","text",el("strong","",label+" · "),cleanDisplayText(text,180)));
  }
  return {cleanDisplayText,cleanObjective,promptContent,replyContent,handoffNotes,original,tokenCount,tokenLabel,taskList,highlights,reference,handoffEstimate,estimatedReduction,chainLine,lastContext,latestTurn};
};
