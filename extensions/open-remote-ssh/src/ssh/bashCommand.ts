/**
 * The command that runs `script` with bash, whatever shell the user of the server has. Those like csh end a text
 * at a line break and read `!` and `$(` in quotes in their own way, so it only sees letters and digits of it.
 * @param args What the script gets as `$1` and on, quoted for the shell.
 */
export function bashCommand(script: string, options: { readonly isLogin?: boolean; readonly args?: string } = {}): string {
    const encoded = Buffer.from(script).toString('base64');
    return `bash ${options.isLogin ? '-lc' : '-c'} 'eval "$(echo ${encoded} | base64 -d)"' bash ${options.args ?? ''}`.trim();
}
