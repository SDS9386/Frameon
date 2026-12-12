function gridCells({left, top, width, height}, layout = {mode: "custom", rows: 2, cols: 2}, count = 4) {
  if (![left, top, width, height, count].every(Number.isInteger) || width < 1 || height < 1 || count < 1)
    throw new Error("모니터 작업 영역 또는 방송 창 수를 확인하세요.");
  let {rows, cols} = layout;
  switch (layout.mode) {
    case "row": rows = 1; cols = count; break;
    case "column": rows = count; cols = 1; break;
    case "auto":
      cols = Math.min(count, Math.max(1, Math.round(Math.sqrt(count * width / height * 9 / 16))));
      rows = Math.ceil(count / cols);
      break;
    case "custom": break;
    default: throw new Error("배치 형식을 선택하세요.");
  }
  if (![rows, cols].every(n => Number.isSafeInteger(n) && n > 0) || rows > height || cols > width)
    throw new Error("행과 열은 작업 영역 안에 들어가는 양의 정수여야 합니다.");
  return Array.from({length: Math.min(count, rows * cols)}, (_, index) => {
    const row = Math.floor(index / cols);
    const column = index % cols;
    const rowSize = layout.mode === "auto" ? Math.min(cols, count - row * cols) : cols;
    const x = Math.floor(column * width / rowSize);
    const y = Math.floor(row * height / rows);
    return {left: left + x, top: top + y, width: Math.floor((column + 1) * width / rowSize) - x,
      height: Math.floor((row + 1) * height / rows) - y};
  });
}
