-- 日结默认结算前一天，也可补算更早的工作日，旧默认模板却写“今日”且不含日期。
-- 默认模板改为写明载荷里的工作日期 {date}。只改仍等于旧默认原文的行，管理员改过的
-- 模板、启用开关与通道不动（与 20260927100000 同口径）。换行用 chr(10) 拼接，
-- 匹配不受 standard_conforming_strings 影响。
UPDATE "NotificationRule"
   SET "messageTemplate" = '**师傅日薪结算完成**' || chr(10) || '工作日期：{date}' || chr(10)
         || '师傅数：{workerCount}' || chr(10) || '总金额：¥{totalAmount}',
       "updatedAt" = CURRENT_TIMESTAMP
 WHERE "eventType" = 'DAILY_WORKER_SALARY'
   AND "messageTemplate" = '**今日师傅日薪结算完成**' || chr(10) || '师傅数：{workerCount}'
         || chr(10) || '总金额：¥{totalAmount}';
