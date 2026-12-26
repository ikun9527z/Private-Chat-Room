document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('clear-all-btn').addEventListener('click', clearAllMessages);
    loadMessages();
});

// 服务端配置了 ADMIN_TOKEN 时，首次会提示输入并保存在会话中
async function adminFetch(url, options = {}, retried = false) {
    const headers = new Headers(options.headers || {});
    const token = sessionStorage.getItem('adminToken');
    if (token) headers.set('x-admin-token', token);

    const response = await fetch(url, { ...options, headers });

    if (response.status === 401 && !retried) {
        const input = prompt('该操作需要管理令牌（服务端 ADMIN_TOKEN）：');
        if (input) {
            sessionStorage.setItem('adminToken', input);
            return adminFetch(url, options, true);
        }
    }
    return response;
}

async function readError(response) {
    try {
        const data = await response.json();
        return data.error || response.statusText;
    } catch (error) {
        return response.statusText;
    }
}

async function loadMessages() {
    try {
        const response = await adminFetch('/admin/messages');
        if (!response.ok) throw new Error(await readError(response));

        const messages = await response.json();
        displayMessages(messages);
        document.getElementById('message-count').textContent = `共 ${messages.length} 条记录`;
    } catch (error) {
        console.error('加载消息失败:', error);
        document.getElementById('message-count').textContent = '加载失败：' + error.message;
    }
}

function displayMessages(messages) {
    const tbody = document.querySelector('#messageTable tbody');
    tbody.innerHTML = '';

    if (!messages.length) {
        const tr = document.createElement('tr');
        tr.className = 'empty-row';
        const td = document.createElement('td');
        td.colSpan = 5;
        td.textContent = '暂无聊天记录';
        tr.appendChild(td);
        tbody.appendChild(tr);
        return;
    }

    messages.forEach((message) => {
        const tr = document.createElement('tr');

        const nicknameTd = document.createElement('td');
        nicknameTd.textContent = message.nickname || '';

        const contentTd = document.createElement('td');
        contentTd.className = 'content-cell';
        contentTd.textContent = message.content;

        const typeTd = document.createElement('td');
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = message.type === 'file' ? '文件' : message.type === 'voice' ? '语音' : '文本';
        typeTd.appendChild(tag);

        const timeTd = document.createElement('td');
        timeTd.className = 'time-cell';
        timeTd.textContent = formatTime(message.timestamp);

        const actionTd = document.createElement('td');
        const deleteBtn = document.createElement('button');
        deleteBtn.className = 'delete-btn';
        deleteBtn.textContent = '删除';
        deleteBtn.addEventListener('click', () => deleteMessage(message.id));
        actionTd.appendChild(deleteBtn);

        tr.append(nicknameTd, contentTd, typeTd, timeTd, actionTd);
        tbody.appendChild(tr);
    });
}

function formatTime(timestamp) {
    if (!timestamp) return '';
    let value = timestamp;
    if (typeof value === 'string' && !/[zZ]$|[+-]\d{2}:?\d{2}$/.test(value)) {
        value = value.replace(' ', 'T') + 'Z';
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString('zh-CN', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
    });
}

async function deleteMessage(id) {
    if (!confirm('确定要删除这条消息吗？删除后相关文件也会被永久删除！')) return;

    try {
        const response = await adminFetch(`/admin/messages/${id}`, { method: 'DELETE' });
        if (!response.ok) throw new Error(await readError(response));
        loadMessages();
    } catch (error) {
        console.error('删除失败:', error);
        alert('删除失败：' + error.message);
    }
}

async function clearAllMessages() {
    if (!confirm('确定要清空所有聊天记录吗？所有消息和相关文件将被永久删除！')) return;

    try {
        const response = await adminFetch('/admin/messages/all', { method: 'DELETE' });
        if (!response.ok) throw new Error(await readError(response));
        loadMessages();
        alert('所有聊天记录已清空');
    } catch (error) {
        console.error('清空失败:', error);
        alert('清空失败：' + error.message);
    }
}
