import type { ReactElement, SVGProps } from 'react'

/**
 * 下载中心图标：一根细箭头落进托盘，描边和旁边的控制台 / 设置图标一样细，
 * 比 antd 的 DownloadOutlined（实心厚箭头 + 长底托）在小尺寸下干净得多。
 *
 * className / style 必须透传给 <svg>：antd 的 Menu 是把图标 cloneElement 后，直接把
 * `.ant-dropdown-menu-item-icon`（图标槽宽度 + 右外边距）加在图标元素自己身上。不透传的话
 * 只有「下载中心」这一项没有外边距，文字会贴在图标上，另外几项却是正常的。
 * 尺寸跟随字号（1em），颜色取 currentColor。
 */
export default function DownloadIcon({
  className,
  ...rest
}: SVGProps<SVGSVGElement>): ReactElement {
  return (
    <svg
      {...rest}
      className={className ? `titlebar-download-icon ${className}` : 'titlebar-download-icon'}
      viewBox="0 0 1024 1024"
      width="1em"
      height="1em"
      fill="none"
      stroke="currentColor"
      strokeWidth="88"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M512 144v480" />
      <path d="M304 432l208 208 208-208" />
      <path d="M880 640v171a85 85 0 0 1-85 85H229a85 85 0 0 1-85-85V640" />
    </svg>
  )
}
