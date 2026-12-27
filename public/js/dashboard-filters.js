// Existing toolbar fields keep their original search handlers and default visibility.
const dashboardFilters = {
  native: {
    sCampaignName:'campaign_name', sStatus:'status', sFromDate:'from_date', sToDate:'to_date',
    ciCampaign:'campaign_name', ciCustomerName:'name', ciEmail:'email', ciSns:'sns', ciChannel:'channel',
    cnCampaign:'campaign_name', cnCustomerName:'name', cnEmail:'email', cnSns:'sns',
    docName:'name', docEmail:'email', docStatus:'status', mgrName:'name', mgrEmail:'email', mgrStatus:'status',
    recStatus:'status', noticeKeyword:'title', surveyTitle:'title', surveyCategory:'categories',
    surveyStatus:'status', svCustKeyword:'email', spName:'patient_name', spCampaign:'campaign_name',
  },
  extra: {
    campaigns: 'customer_count collect_items has_image has_html has_youtube created_at discount_rate total_fee payment_confirmed_at',
    doctors: 'license_no specialty mobile created_at',
    managers: 'department position mobile created_at',
    staff_patients: 'visited_at visit_type staff_name other_name patient_user_id nationality patient_email patient_mobile',
    recruiters: 'company_name business_no recruiter_license_no ceo_name surety_bond_no commission_rate contact_name contact_email contact_mobile created_at',
    notices: 'is_pinned created_by view_count created_at updated_at',
    videos: 'title author_name memo created_at',
    surveys: 'id updated_at',
    svcustomers: 'name user_id hospital_serial mobile submission_count last_submitted_at',
    customers_by_name: 'any_treated treated_amount payment_amount_sum treated_at doctor_name manager_name treatment_discount_rate payment_method user_id hospital_patient_id customer_note nationality birth_ymd mobile recruiter_name',
    customers_by_campaign: 'treated_at doctor_name manager_name treatment_discount_rate payment_method user_id hospital_patient_id customer_note nationality birth_ymd mobile recruiter_name visit_type treatment_amount payment_amount gender phone address postal_code job company',
  },
  create(grid, toolbar) {
    const family = grid.gridId.replace(/^staff_patients_.+$/, 'staff_patients').replace(/^videos_.+$/, 'videos');
    const keys = (this.extra[family] || '').split(' ');
    const group = toolbar.querySelector('.toolbar-group');
    group?.classList.add('grid-filter-fields');
    for (const col of grid.columns) {
      if (!keys.includes(col.key)) continue;
      const field = document.createElement('div');
      field.dataset.extraFilter = col.key;
      const label = document.createElement('label');
      label.textContent = col.label.replace(/<br>.*/i,'').replace(/<[^>]+>/g,'');
      const choices = col.key === 'gender' ? ['남','여'] : ['visit_type','any_treated'].includes(col.key) ? ['시술','미시술'] :
        /^(has_image|has_html|has_youtube|is_pinned)$/.test(col.key) ? ['예','아니오'] : null;
      const input = document.createElement(choices ? 'select' : 'input');
      input.id = label.htmlFor = grid.gridId + '_filter_' + col.key;
      if (choices) input.append(new Option('전체',''), new Option(choices[0],col.key === 'gender' ? 'M' : '1'), new Option(choices[1],col.key === 'gender' ? 'F' : '0'));
      else {
        input.type = col.key.endsWith('_at') ? 'date' :
          /^(id|customer_count|collect_items|discount_rate|total_fee|commission_rate|view_count|treated_amount|payment_amount_sum|submission_count|treatment_amount|payment_amount|treatment_discount_rate)$/.test(col.key) ? 'number' : 'text';
        if (input.type === 'number') input.step = 'any';
        input.placeholder = label.textContent + ' 검색';
        input.onkeydown = e => { if (e.key === 'Enter') grid.filterSearch.click(); };
      }
      field.append(label,input);
      if (group) group.append(field);
      else grid.filterSearch.before(field);
    }
  },
};
