'use strict';
// MCP-13: presentation-only, safe default project summary.
// No network, Send, mutable schedule access, or privileged Electron IPC.
(function registerProjectView(root){
 function readableStatus(task){
  if(task.handoff_requires_owner_reconfigure===true)return 'Нужно подтверждение';
  switch(task.status){
   case 'unknown':return 'Доставка не подтверждена';
   case 'sending':case 'checking':case 'verifying':return 'Идёт проверка';
   case 'paused':return 'На паузе';
   case 'scheduled':return task.enabled===true?'Работает':'Остановлено';
   case 'blocked':return 'Заблокировано';
   case 'failed':return 'Ошибка';
   default:return 'Состояние неизвестно';
  }
 }
 function verifiedWork(task){
  const data=task.work_efficiency||{};
  const value=data.verified_work_results;
  const verified=Number.isSafeInteger(value)&&value>=0?value:0;
  if(data.last_work_result_status==='VERIFIED')
   return 'Проверенных изменений кода: '+verified;
  if(data.last_work_result_status==='SELF_REPORT')
   return 'Есть самоотчёт, независимой проверки пока нет';
  return 'Нет подтверждённых изменений кода';
 }
 function presentProject(task={},serviceStatus={}){
  const chat=typeof task.url==='string'?task.url:'';
  // Existing Smart V2 schedules predate project_label and use smart_v2_project.
  // Never render two unrelated legacy project controls with an empty title.
  const label=typeof task.project_label==='string'&&task.project_label.trim()?
    task.project_label.trim():
    typeof task.smart_v2_project==='string'&&task.smart_v2_project.trim()?
      task.smart_v2_project.trim():chat||'Проект без названия';
  const title=label.slice(0,100);
  let state=readableStatus(task);
  let primaryAction=null,primaryLabel='Ожидаем',primaryDisabled=true;
  let next='Сверьте состояние задания',reason='Состояние не подтверждено';
  const receiptPending=!!task.verification||!!task.active_slot_id||!!task.smart_v2_pending_action||
   task.manual_once===true;
  if(task.handoff_requires_owner_reconfigure===true){
   next='Подтвердите перенос чата и его новую вкладку';
   reason='Перенос чата требует подтверждения владельца и браузера';
  }else if(receiptPending){
   next='Дождитесь проверки незавершённого действия. Повторный запуск запрещён';
   reason='Предыдущая отправка или квитанция ещё не завершена';
  }else if(task.status==='unknown'){
   primaryAction='recheck_unknown';primaryLabel='Перепроверить доставку';primaryDisabled=false;
   next='Перепроверьте доставку. Повторная отправка заблокирована';
   reason='Последняя отправка не подтверждена';
  }else if(['sending','checking','verifying'].includes(task.status)){
   next='Дождитесь завершения проверки отправки; повтор запрещён';
   reason='Проверка ещё не завершена';
  }else if(task.status==='scheduled'&&task.enabled===true){
   primaryAction='pause';primaryLabel='Пауза';primaryDisabled=false;
   const browserDown=serviceStatus.browserBackendReachable===false;
   const extensionDown=Object.hasOwn(serviceStatus,'extensionTransportConnected')?
    serviceStatus.extensionTransportConnected!==true:serviceStatus.extensionConnected===false;
   if(browserDown||extensionDown){
    state='Ожидает Chrome';
    next=browserDown?'Восстановите подключение локального браузера':'Проверьте подключение расширения кнопкой выше';
    reason=browserDown?'Браузер недоступен, отправка невозможна':'Не получено подтверждение соединения с расширением Chrome';
   }else if(task.browserConfirmed!==true){
    state='Ожидает вкладку';
    next='Подтвердите точную вкладку кнопкой «Проверить без отправки»';
    reason='Вкладка этого чата ещё не подтверждена; отправка запрещена';
   }else{
    state='Ожидает запуска';
    next=task.next_task_mode===true?'Ожидаем очередной слот и завершённый ответ со строкой «Следующая задача:»':'Ожидаем ответ ChatGPT или подтверждённый результат работы';
    reason=task.next_task_mode===true?'Ожидание следующего допустимого запуска':'Ожидание результата работы';
   }
  }else if(task.status==='paused'&&task.enabled!==true){
   const browserDown=serviceStatus.browserBackendReachable===false;
   const freshProbe=Object.hasOwn(serviceStatus,'extensionTransportConnected');
   const extensionDown=freshProbe?
    serviceStatus.extensionTransportConnected!==true:
    serviceStatus.extensionConnected===false;
   const missingApprovedTab=task.browserConfirmed===false;
   if(browserDown||extensionDown||missingApprovedTab){
    next=browserDown?'Восстановите подключение локального браузера':
      extensionDown?'Проверьте подключение расширения кнопкой выше':
      'Подтвердите точную вкладку кнопкой «Проверить без отправки»';
    reason=browserDown?'Браузер недоступен, отправка невозможна':
      extensionDown?'Не получено подтверждение соединения AutoSend с расширением Chrome':
      'Вкладка этого чата ещё не подтверждена; отправка запрещена';
   }else{
    primaryAction=task.guided_first_run===true&&!task.first_cycle_started_at?'start_first':'start';
    primaryLabel='Запустить';primaryDisabled=false;
    next='Проверьте вкладку без отправки, затем нажмите «Запустить»';
    reason=task.browserConfirmed===true?'Остановлено владельцем':
      'Вкладка пока не подтверждена';
   }
  }else if(task.status==='blocked'||task.status==='failed'){
   next='Откройте диагностику, устраните блокировку и подтвердите состояние';
   reason='Требуется проверка причины остановки';
  }
  if(typeof task.last_error==='string'&&task.last_error.trim()&&
     ['unknown','blocked','failed'].includes(task.status))
   reason+=': '+task.last_error.trim().slice(0,240);
  return Object.freeze({title,chat,state,result:verifiedWork(task),next,reason,
    primaryAction,primaryLabel,primaryDisabled});
 }
 const api=Object.freeze({presentProject});
 if(typeof module!=='undefined'&&module.exports)module.exports=api;
 if(root)root.McpGoProjectView=api;
})(typeof window==='undefined'?null:window);
