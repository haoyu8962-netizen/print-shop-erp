"use client"

import * as React from "react"

import { cn } from "@/lib/utils"
import { useHorizontalScrollCue } from "@/components/ui/use-horizontal-scroll-cue"

// 全站数据表表头的唯一口径：浅底、12px、500、次要色。挂在滚动容器上，
// Table 原子件与 TableScrollArea 里的原生 <thead> 因此得到同一套表头，
// 不再依赖每张表各写一遍（漏写时会退回浏览器默认的 14px 粗体）。
export const TABLE_HEAD_STYLE =
  "[&_thead]:border-b [&_thead]:bg-muted/40 [&_thead_th]:text-xs [&_thead_th]:font-medium [&_thead_th]:text-muted-foreground"

// 注意：外层这个可键盘聚焦的滚动容器（role=region + aria-label +
// tabIndex）是本地相对 shadcn 原版加的，responsive-tables 门禁依赖它。
// `shadcn add table --overwrite` 会静默抹掉——见 CLAUDE.md §15.6 旁的
// registry 漂移清单。
//
// label 可传：此前 aria-label 硬编码成「数据表格」，同一页渲染多张表时
// 同页存在多张数据表时会出现多个同名地标，读屏器
// 的地标列表里根本分不出谁是谁。默认值保留原文案，避免一次性改崩。
function Table({
  className,
  label = "数据表格",
  ...props
}: React.ComponentProps<"table"> & { label?: string }) {
  const scrollRef = useHorizontalScrollCue<HTMLDivElement>()

  return (
    <div
      ref={scrollRef}
      data-slot="table-container"
      role="region"
      aria-label={label}
      tabIndex={0}
      className={cn(
        "admin-horizontal-scroll-cue relative w-full overflow-x-auto overscroll-x-contain focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
        TABLE_HEAD_STYLE
      )}
    >
      <table
        data-slot="table"
        className={cn("w-full caption-bottom text-sm", className)}
        {...props}
      />
    </div>
  )
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn("[&_tr]:border-b", className)}
      {...props}
    />
  )
}

function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
  return (
    <tbody
      data-slot="table-body"
      className={cn("[&_tr:last-child]:border-0", className)}
      {...props}
    />
  )
}

function TableRow({ className, ...props }: React.ComponentProps<"tr">) {
  return (
    <tr
      data-slot="table-row"
      className={cn(
        "border-b transition-colors hover:bg-muted/50 has-aria-expanded:bg-muted/50 data-[state=selected]:bg-muted",
        className
      )}
      {...props}
    />
  )
}

function TableHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        "h-10 px-2 text-left align-middle whitespace-nowrap [&:has([role=checkbox])]:pr-0",
        className
      )}
      {...props}
    />
  )
}

function TableCell({ className, ...props }: React.ComponentProps<"td">) {
  return (
    <td
      data-slot="table-cell"
      className={cn(
        "p-2 align-middle whitespace-nowrap [&:has([role=checkbox])]:pr-0",
        className
      )}
      {...props}
    />
  )
}

export {
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
}
