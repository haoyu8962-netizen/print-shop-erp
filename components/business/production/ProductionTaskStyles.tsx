/** 生产任务包含的款式；列表页用 limit 控制行数，其余在任务详情中查看。 */
export function ProductionTaskStyles({ id, styles, limit = styles.length }: { id?: string; styles: Array<{ id: string; text: string }>; limit?: number }) {
  if (!styles.length) return null;
  return <ul id={id} className="min-w-0 space-y-1 text-sm text-muted-foreground">
    {styles.slice(0, limit).map(style => <li key={style.id} className="admin-wrap-anywhere">{style.text}</li>)}
    {styles.length > limit && <li>另有 {styles.length - limit} 款，打开任务查看</li>}
  </ul>;
}
