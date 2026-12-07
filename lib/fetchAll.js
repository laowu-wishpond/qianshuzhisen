// Supabase（PostgREST）一次查詢最多只回傳 1000 列，超過的會被悄悄截掉、不會報錯
//（.limit(2000) 也沒用，上限是伺服器端設定的）。
// 這個函式用分頁把全部列都抓回來。
// build：每次呼叫都要回傳一個「新的」查詢（要有固定排序，最後用 id 當排序依據，換頁才不會漏列或重複），
//        不要自己加 .limit() / .range()。
export const PAGE_SIZE = 1000;

export async function fetchAll(build, { pageSize = PAGE_SIZE, maxRows = 50000 } = {}) {
  const rows = [];
  for (let start = 0; start < maxRows; start += pageSize) {
    const { data, error } = await build().range(start, start + pageSize - 1);
    if (error) return { data: null, error };
    const page = data || [];
    rows.push(...page);
    if (page.length < pageSize) break;
  }
  return { data: rows, error: null };
}
