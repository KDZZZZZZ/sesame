// Record local collection continuity at the moment it was witnessed. Reconstructing a feed later
// cannot establish that an earlier decision saw it with complete coverage.
export function installCoverage(controller) {
  const db=controller.db;
  db.exec(`CREATE TABLE IF NOT EXISTS news_coverage_intervals(
    channel TEXT NOT NULL, revision INTEGER NOT NULL, collector TEXT NOT NULL, first_at INTEGER NOT NULL,
    end_at INTEGER NOT NULL, known_at INTEGER NOT NULL, reason TEXT NOT NULL,
    PRIMARY KEY(channel,revision,collector,end_at,reason)
  );
  CREATE INDEX IF NOT EXISTS news_coverage_scope ON news_coverage_intervals(channel,revision,known_at,end_at);`);
  const save=db.prepare('INSERT OR IGNORE INTO news_coverage_intervals VALUES(?,?,?,?,?,?,?)');
  controller.recordCoverage=(job,channelRefs,first,end,reason)=>{
    if(!Number.isSafeInteger(first)||!Number.isSafeInteger(end)||first>=end)return;
    const at=controller.clock();
    for(const ref of channelRefs)save.run(ref.id,ref.revision,job.def.ref.id,first,end,at,reason);
  };
  const lookup=db.prepare(`SELECT first_at,end_at,reason FROM news_coverage_intervals WHERE channel=? AND revision=? AND
    known_at<=? AND first_at<? AND end_at>? ORDER BY first_at,end_at`);
  controller.windowCoverage=req=>{
    const selection=req.window, gaps=[];let complete=true,truncated=false,missing=false;
    if(req.timeBasis!=='availableAt')return {state:'unknown',gaps,truncated};
    for(const ref of req.channelRefs){
      let through=selection.startAt;
      for(const row of lookup.iterate(ref.id,ref.revision,req.dataCutoffAt,selection.endAt,selection.startAt)){
        if(row.reason==='observed') {
          if(row.first_at<=through)through=Math.max(through,row.end_at);
        }else{
          missing=true;
          if(gaps.length<100)gaps.push({channelRef:ref,startAt:Math.max(row.first_at,selection.startAt),
            endAt:Math.min(row.end_at,selection.endAt),reason:row.reason});
          else truncated=true;
        }
      }
      if(through<selection.endAt)complete=false;
    }
    return {state:missing?'gap':complete?'observed':'unknown',gaps,truncated};
  };
}
