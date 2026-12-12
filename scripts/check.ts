// 對照腳本（plan v24）：npm run check -- store|struct|edit|mesh|threads
const sub = process.argv[2];
console.error(`還沒有子命令 ${sub ?? ''}`);
process.exit(1);
